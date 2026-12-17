
import { randomUUID } from "node:crypto";

import { supabaseAdmin } from "@/integrations/supabase/client.server";

import {
  DEFAULT_BATCH_COOLDOWN_SECONDS,
  SEND_BATCH,
  type Letter,
  type SmtpSettings,
} from "./mail";

import {
  sendLetters,
  type SendResult,
} from "./smtp.server";

import { syncWorkerSchedule } from "./worker-schedule.server";

export type SenderJobRow = {
  id: string;
  owner_key: string;

  status: "queued" | "running" | "stopped" | "finished" | "failed";

  smtp_host: string;
  smtp_port: number;
  smtp_security: "ssl" | "starttls" | "none";

  smtp_username: string;
  smtp_password: string | null;
  auth_method: string;

  from_name: string;
  from_email: string;
  reply_to: string;

  subject: string;
  html: string;
  text: string;
  email_url: string;

  pause_ms: number;
  batch_cooldown_seconds: number;

  recipients: string[];

  next_index: number;
  total_recipients: number;

  sent_count: number;
  failed_count: number;

  error_message: string | null;

  outcomes: SendResult[];

  claim_token: string | null;
  claim_expires_at: string | null;

  created_at: string;
  updated_at: string;
};

type StepResult = {
  active: boolean;
  doneBatch: boolean;
  waitingCooldown?: boolean;
};

const MICRO_CHUNK_SIZE = 10;

const DEFAULT_STEP_BUDGET_MS = 18_000;

const CLAIM_LEASE_SECONDS = 120;

const STOP_BUFFER_MS = 2_500;

/**
 * Atomically claim the next eligible job.
 *
 * Multiple cron executions can safely call this function.
 */
async function claimNextJob(): Promise<{
  job: SenderJobRow | null;
  token: string | null;
}> {
  const token = randomUUID();

  const { data, error } = await supabaseAdmin
    .rpc("claim_sender_job", {
      p_claim_token: token,
      p_lease_seconds: CLAIM_LEASE_SECONDS,
    })
    .maybeSingle();

  if (error) {
    console.error("Sender claim error:", error);

    return {
      job: null,
      token: null,
    };
  }

  if (!data) {
    return {
      job: null,
      token: null,
    };
  }

  return {
    job: data as SenderJobRow,
    token,
  };
}

/**
 * Release a claim without touching updated_at.
 *
 * This preserves the actual batch cooldown timestamp.
 */
async function releaseClaim(
  jobId: string,
  token: string,
): Promise<void> {
  const { error } = await supabaseAdmin
    .from("sender_jobs")
    .update({
      claim_token: null,
      claim_expires_at: null,
    })
    .eq("id", jobId)
    .eq("claim_token", token);

  if (error) {
    console.error("Sender claim release error:", error);
  }
}

/**
 * Update a job only if this worker still owns its claim.
 */
async function updateClaimedJob(
  jobId: string,
  token: string,
  changes: Record<string, unknown>,
): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from("sender_jobs")
    .update(changes)
    .eq("id", jobId)
    .eq("claim_token", token)
    .in("status", ["queued", "running"])
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("Sender job update error:", error);
    return false;
  }

  return Boolean(data);
}

/**
 * Mark a job as failed.
 */
async function failJob(
  job: SenderJobRow,
  token: string,
  message: string,
): Promise<void> {
  await updateClaimedJob(job.id, token, {
    status: "failed",
    error_message: message,
    smtp_password: null,
    claim_token: null,
    claim_expires_at: null,
    updated_at: new Date().toISOString(),
  });

  await syncWorkerSchedule();
}

/**
 * Complete a job without overriding a concurrent stop request.
 */
async function finishJob(
  job: SenderJobRow,
  token: string,
): Promise<boolean> {
  const finished = await updateClaimedJob(
    job.id,
    token,
    {
      status: "finished",
      error_message: null,
      smtp_password: null,
      claim_token: null,
      claim_expires_at: null,
      updated_at: new Date().toISOString(),
    },
  );

  await syncWorkerSchedule();

  return finished;
}

/**
 * Save one recipient result using the atomic database function.
 *
 * This avoids rewriting the entire outcomes JSON array
 * in application code.
 */
async function saveRecipientResult(
  job: SenderJobRow,
  token: string,
  expectedIndex: number,
  result: SendResult,
): Promise<{
  saved: boolean;
  status?: string;
  nextIndex?: number;
}> {
  const { data, error } = await supabaseAdmin
    .rpc("record_sender_outcome", {
      p_job_id: job.id,
      p_claim_token: token,
      p_expected_index: expectedIndex,
      p_outcome: result,
    })
    .maybeSingle();

  if (error) {
    console.error("Recipient checkpoint error:", error);

    return {
      saved: false,
    };
  }

  if (!data) {
    return {
      saved: false,
    };
  }

  return {
    saved: true,
    status: data.current_status,
    nextIndex: data.current_index,
  };
}

/**
 * Process one sender micro-chunk.
 */
async function processSingleBatch(
  stepBudgetMs = DEFAULT_STEP_BUDGET_MS,
): Promise<StepResult> {
  const { job, token } = await claimNextJob();

  if (!job || !token) {
    const active = await syncWorkerSchedule();

    return {
      active,
      doneBatch: false,
    };
  }

  try {
    if (!Array.isArray(job.recipients)) {
      await failJob(
        job,
        token,
        "Invalid recipient list.",
      );

      return {
        active: false,
        doneBatch: false,
      };
    }

    if (!job.smtp_password) {
      await failJob(
        job,
        token,
        "SMTP password expired or missing.",
      );

      return {
        active: false,
        doneBatch: false,
      };
    }

    const startIndex = Math.max(
      0,
      Number(job.next_index) || 0,
    );

    const total = job.recipients.length;

    if (startIndex >= total) {
      await finishJob(job, token);

      return {
        active: false,
        doneBatch: true,
      };
    }

    /**
     * The database claim function checks cooldown eligibility.
     * Keep the configured cooldown as an additional safeguard.
     */
    const cooldownSeconds =
      job.batch_cooldown_seconds ??
      DEFAULT_BATCH_COOLDOWN_SECONDS;

    if (
      startIndex > 0 &&
      startIndex % SEND_BATCH === 0 &&
      cooldownSeconds > 0
    ) {
      const elapsed =
        Date.now() - new Date(job.updated_at).getTime();

      if (elapsed < cooldownSeconds * 1000) {
        await releaseClaim(job.id, token);

        return {
          active: true,
          doneBatch: false,
          waitingCooldown: true,
        };
      }
    }

    /**
     * Never cross the configured 50-recipient boundary.
     */
    const groupEnd = Math.min(
      total,
      startIndex +
        (SEND_BATCH - (startIndex % SEND_BATCH)),
    );

    const chunkEnd = Math.min(
      groupEnd,
      startIndex + MICRO_CHUNK_SIZE,
    );

    const recipients = job.recipients.slice(
      startIndex,
      chunkEnd,
    );

    if (!recipients.length) {
      await finishJob(job, token);

      return {
        active: false,
        doneBatch: true,
      };
    }

    const smtp: SmtpSettings = {
      host: job.smtp_host,
      port: job.smtp_port,
      security: job.smtp_security,
      authMethod: job.auth_method || "plain",
      username: job.smtp_username,
      password: job.smtp_password,
      fromName: job.from_name,
      fromEmail: job.from_email,
      replyTo: job.reply_to,
    };

    const letter: Letter = {
      subject: job.subject,
      html: job.html,
      text: job.text,
      emailUrl: job.email_url,
    };

    let nextIndex = startIndex;

    let checkpointFailed = false;
    let stopRequested = false;

    let savedCount = 0;

    const deadline = Date.now() + stepBudgetMs;

    /**
     * SMTP progress is committed as each result arrives.
     * A database failure stops the next SMTP attempt.
     */
    const result = await sendLetters(
      smtp,
      letter,
      recipients,
      job.pause_ms,

      async (recipientResult, recipientIndex) => {
        const expectedIndex =
          startIndex + recipientIndex;

        const checkpoint = await saveRecipientResult(
          job,
          token,
          expectedIndex,
          recipientResult,
        );

        if (!checkpoint.saved) {
          checkpointFailed = true;
          return;
        }

        nextIndex = checkpoint.nextIndex!;
        savedCount++;

        // Preserve stop requests made by another worker.
        if (checkpoint.status === "stopped") {
          stopRequested = true;
        }
      },

      {
        shouldStop: () =>
          checkpointFailed ||
          stopRequested ||
          Date.now() >= deadline - STOP_BUFFER_MS,
      },
    );

    /**
     * Do not advance progress if the database checkpoint failed.
     * The lease will allow later recovery.
     */
    if (checkpointFailed) {
      await releaseClaim(job.id, token);

      return {
        active: true,
        doneBatch: false,
      };
    }

    /**
     * A stopped job must never be changed back to running.
     */
    if (stopRequested) {
      await releaseClaim(job.id, token);

      const active = await syncWorkerSchedule();

      return {
        active,
        doneBatch: savedCount > 0,
      };
    }

    /**
     * Handle connection or authentication failures.
     */
    if (result.error) {
      await failJob(
        job,
        token,
        result.error,
      );

      return {
        active: false,
        doneBatch: true,
      };
    }

    /**
     * Complete the job after the last recipient.
     */
    if (nextIndex >= total) {
      const finished = await finishJob(job, token);

      return {
        active: !finished,
        doneBatch: true,
      };
    }

    /**
     * Release immediately after a successful micro-chunk.
     */
    await releaseClaim(job.id, token);

    const reachedBoundary =
      nextIndex > 0 &&
      nextIndex % SEND_BATCH === 0;

    return {
      active: true,
      doneBatch: savedCount > 0,
      waitingCooldown: reachedBoundary,
    };
  } catch (error) {
    console.error(
      "Sender job processing error:",
      error,
    );

    await releaseClaim(job.id, token);

    return {
      active: true,
      doneBatch: false,
    };
  }
}

/**
 * Runs sender work within the available execution budget.
 *
 * Multiple micro-chunks can be processed in one invocation,
 * subject to the configured batch cooldown.
 */
export async function runSenderJobStep(
  opts?: {
    budgetMs?: number;
  },
): Promise<{
  active: boolean;
  doneBatch: boolean;
}> {
  const budgetMs = Math.max(
    1_000,
    opts?.budgetMs ?? DEFAULT_STEP_BUDGET_MS,
  );

  const deadline = Date.now() + budgetMs;

  let result = await processSingleBatch(
    Math.min(budgetMs, 16_000),
  );

  while (
    result.active &&
    result.doneBatch &&
    !result.waitingCooldown &&
    Date.now() < deadline - 3_000
  ) {
    const remaining = deadline - Date.now();

    if (remaining <= 3_000) {
      break;
    }

    result = await processSingleBatch(
      Math.min(16_000, remaining - 1_000),
    );
  }

  return {
    active: result.active,
    doneBatch: result.doneBatch,
  };
}
