import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { DEFAULT_BATCH_COOLDOWN_SECONDS, SEND_BATCH, type Letter, type SmtpSettings } from "./mail";
import { sendLetters, type SendResult } from "./smtp.server";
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
  from_name: string;
  from_email: string;
  reply_to: string;
  subject: string;
  html: string;
  text: string;
  email_url: string;
  pause_ms: number;
  batch_cooldown_seconds?: number;
  recipients: string[];
  next_index: number;
  total_recipients: number;
  sent_count: number;
  failed_count: number;
  error_message: string | null;
  outcomes: Array<{ email: string; ok: boolean; error?: string }>;
  created_at: string;
  updated_at: string;
};

// In-process lock to guard against overlapping invocations on the same instance
const activeJobsInFlight = new Set<string>();

// Distributed lease lock: if a job was updated within the last 30s and is actively sending,
// concurrent workers back off.
const LEASE_LOCK_MS = 30_000;

// Up to 10 emails per HTTP execution step to fit safely within cloud worker timeouts
const MICRO_CHUNK_SIZE = 10;

/** Executes one atomic micro-step of emails for the oldest active sender job. */
async function processSingleBatch(stepBudgetMs = 18_000): Promise<{
  active: boolean;
  doneBatch: boolean;
  waitingCooldown?: boolean;
}> {
  // 1. Fetch the oldest active job
  const { data: job, error } = await supabaseAdmin
    .from("sender_jobs")
    .select("*")
    .in("status", ["queued", "running"])
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error || !job) {
    await syncWorkerSchedule();
    return { active: false, doneBatch: false };
  }

  const currentJob = job as SenderJobRow;

  // Check if stopped or missing credentials
  if (currentJob.status === "stopped") {
    await syncWorkerSchedule();
    return { active: false, doneBatch: false };
  }

  if (!currentJob.smtp_password) {
    await supabaseAdmin
      .from("sender_jobs")
      .update({
        status: "failed",
        error_message: "SMTP password expired or missing.",
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);
    await syncWorkerSchedule();
    return { active: false, doneBatch: false };
  }

  // Prevent duplicate execution on the same server instance
  if (activeJobsInFlight.has(currentJob.id)) {
    return { active: true, doneBatch: false };
  }

  const startIdx = currentJob.next_index;

  // Batch cooldown check: after finishing every 50 emails (index is multiple of 50), pause before next 50
  const cooldownSeconds = currentJob.batch_cooldown_seconds ?? DEFAULT_BATCH_COOLDOWN_SECONDS;
  const isAtBatchBoundary = startIdx > 0 && startIdx % SEND_BATCH === 0;

  if (isAtBatchBoundary && cooldownSeconds > 0 && currentJob.updated_at) {
    const elapsedMs = Date.now() - new Date(currentJob.updated_at).getTime();
    const cooldownMs = cooldownSeconds * 1000;
    if (elapsedMs < cooldownMs) {
      // Cooldown still active: back off and wait for next schedule run
      return { active: true, doneBatch: false, waitingCooldown: true };
    }
  }

  // Distributed lease check: if marked running and touched recently, another worker is sending
  if (currentJob.status === "running") {
    const elapsedMs = Date.now() - new Date(currentJob.updated_at).getTime();
    if (elapsedMs < LEASE_LOCK_MS) {
      return { active: true, doneBatch: false };
    }
  }

  // If all recipients have been processed, finish cleanly
  if (startIdx >= currentJob.recipients.length) {
    await supabaseAdmin
      .from("sender_jobs")
      .update({
        status: "finished",
        smtp_password: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);
    await syncWorkerSchedule();
    return { active: false, doneBatch: true };
  }

  // Calculate the end of the current 50-email group
  const groupEnd = Math.min(
    currentJob.recipients.length,
    startIdx + (SEND_BATCH - (startIdx % SEND_BATCH)),
  );

  // Take up to MICRO_CHUNK_SIZE emails within this 50-email group
  const chunkEnd = Math.min(groupEnd, startIdx + MICRO_CHUNK_SIZE);
  const batch = currentJob.recipients.slice(startIdx, chunkEnd);

  if (batch.length === 0) {
    await supabaseAdmin
      .from("sender_jobs")
      .update({
        status: "finished",
        smtp_password: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);
    await syncWorkerSchedule();
    return { active: false, doneBatch: true };
  }

  // Renew lease lock at current index
  const { data: claimed, error: claimError } = await supabaseAdmin
    .from("sender_jobs")
    .update({
      status: "running",
      updated_at: new Date().toISOString(),
    })
    .eq("id", currentJob.id)
    .eq("next_index", startIdx)
    .select("id")
    .maybeSingle();

  if (claimError || !claimed) {
    return { active: true, doneBatch: false };
  }

  activeJobsInFlight.add(currentJob.id);

  try {
    const smtp: SmtpSettings = {
      host: currentJob.smtp_host,
      port: currentJob.smtp_port,
      security: currentJob.smtp_security,
      authMethod: (currentJob as any).auth_method || "plain",
      username: currentJob.smtp_username,
      password: currentJob.smtp_password,
      fromName: currentJob.from_name,
      fromEmail: currentJob.from_email,
      replyTo: currentJob.reply_to,
    };

    const letter: Letter = {
      subject: currentJob.subject,
      html: currentJob.html,
      text: currentJob.text,
      emailUrl: currentJob.email_url,
    };

    const existingOutcomes = (currentJob.outcomes as Array<{ email: string; ok: boolean; error?: string }>) || [];
    let runningNextIndex = startIdx;
    let runningSentCount = currentJob.sent_count;
    let runningFailedCount = currentJob.failed_count;
    const runningNewOutcomes: SendResult[] = [];

    const deadline = Date.now() + stepBudgetMs;

    // Send chunk with per-email streaming commit to Supabase
    const batchResult = await sendLetters(
      smtp,
      letter,
      batch,
      currentJob.pause_ms,
      async (res, idx) => {
        runningNextIndex = startIdx + idx + 1;
        if (res.ok) runningSentCount++;
        else runningFailedCount++;
        runningNewOutcomes.push(res);

        const isFinishedNow = runningNextIndex >= currentJob.recipients.length;

        await supabaseAdmin
          .from("sender_jobs")
          .update({
            next_index: runningNextIndex,
            sent_count: runningSentCount,
            failed_count: runningFailedCount,
            outcomes: [...existingOutcomes, ...runningNewOutcomes],
            status: isFinishedNow ? "finished" : "running",
            smtp_password: isFinishedNow ? null : currentJob.smtp_password,
            updated_at: new Date().toISOString(),
          })
          .eq("id", currentJob.id);
      },
      {
        // Stop sending before the worker time budget expires
        shouldStop: () => Date.now() >= deadline - 2500,
      },
    );

    const isDoneJob = runningNextIndex >= currentJob.recipients.length || Boolean(batchResult.error);

    if (isDoneJob) {
      await supabaseAdmin
        .from("sender_jobs")
        .update({
          status: batchResult.error ? "failed" : "finished",
          error_message: batchResult.error ?? null,
          smtp_password: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", currentJob.id);

      await syncWorkerSchedule();
      return { active: false, doneBatch: true };
    }

    // Check if we hit the 50-email boundary to enter cooldown
    const reachedCooldown = runningNextIndex > 0 && runningNextIndex % SEND_BATCH === 0;

    return {
      active: true,
      doneBatch: runningNewOutcomes.length > 0,
      waitingCooldown: reachedCooldown,
    };
  } catch (err) {
    console.error("Sender micro-step execution error:", err);
    return { active: true, doneBatch: false };
  } finally {
    activeJobsInFlight.delete(currentJob.id);
  }
}

/**
 * Runs sender work with an optional time budget (in milliseconds).
 * Loops micro-chunks while budget permits, pausing immediately if cooldown is reached.
 */
export async function runSenderJobStep(opts?: { budgetMs?: number }): Promise<{ active: boolean; doneBatch: boolean }> {
  const budgetMs = opts?.budgetMs ?? 18_000;
  const deadline = Date.now() + budgetMs;

  let lastResult = await processSingleBatch(Math.min(budgetMs, 16_000));

  while (
    lastResult.active &&
    lastResult.doneBatch &&
    !lastResult.waitingCooldown &&
    Date.now() < deadline - 3000
  ) {
    lastResult = await processSingleBatch(Math.max(4000, deadline - Date.now() - 1000));
  }

  return lastResult;
}
