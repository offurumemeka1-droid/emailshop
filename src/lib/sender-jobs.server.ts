import { senderSupabaseAdmin, type SenderJobStatus, type SenderOutcome } from "./sender-db.server";
import { DEFAULT_BATCH_COOLDOWN_SECONDS, SEND_BATCH, type Letter, type SmtpSettings } from "./mail";
import { sendLetters, type SendResult } from "./smtp.server";
import { syncWorkerSchedule } from "./worker-schedule.server";

export type SenderJobRow = {
  id: string;
  owner_key: string;
  status: SenderJobStatus;
  smtp_host: string;
  smtp_port: number;
  smtp_security: "ssl" | "starttls" | "none";
  auth_method: "plain" | "login";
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
  batch_cooldown_seconds: number;
  recipients: string[];
  next_index: number;
  total_recipients: number;
  sent_count: number;
  failed_count: number;
  error_message: string | null;
  outcomes: SenderOutcome[];
  created_at: string;
  updated_at: string;
};

// In-process lock to guard against overlapping invocations on the same instance
const activeJobsInFlight = new Set<string>();

// Distributed crash lease: if marked running and touched within 30s, concurrent instances back off
const LEASE_LOCK_MS = 30_000;

// Backoff after a temporary SMTP/login rejection so retries don't keep host rate-limits active
const ERROR_BACKOFF_MS = 30_000;

// Send up to a full 500-email batch over one authenticated SMTP connection
const CHUNK_SIZE = SEND_BATCH;

// Flush the growing outcomes array every 50 emails (or every 10s) to cut DB overhead while renewing the lease
const FLUSH_INTERVAL = 50;
const FLUSH_MAX_AGE_MS = 10_000;

/** Executes one atomic chunk of emails for the requested or oldest active sender job. */
async function processSingleBatch(
  stepBudgetMs = 45_000,
  targetJobId?: string,
): Promise<{
  active: boolean;
  doneBatch: boolean;
  waitingCooldown?: boolean;
}> {
  // 1. Fetch either the targeted job (from a browser nudge) or the oldest active job
  const baseQuery = senderSupabaseAdmin
    .from("sender_jobs")
    .select("*")
    .in("status", ["queued", "running"]);

  const { data: job, error } = targetJobId
    ? await baseQuery.eq("id", targetJobId).maybeSingle()
    : await baseQuery.order("created_at", { ascending: true }).limit(1).maybeSingle();

  if (error || !job) {
    await syncWorkerSchedule();
    return { active: false, doneBatch: false };
  }

  const currentJob = job as SenderJobRow;

  if (currentJob.status === "stopped") {
    await syncWorkerSchedule();
    return { active: false, doneBatch: false };
  }

  if (!currentJob.smtp_password) {
    await senderSupabaseAdmin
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

  if (activeJobsInFlight.has(currentJob.id)) {
    return { active: true, doneBatch: false };
  }

  const startIdx = currentJob.next_index;
  const elapsedSinceUpdateMs = currentJob.updated_at
    ? Date.now() - new Date(currentJob.updated_at).getTime()
    : Number.POSITIVE_INFINITY;

  // Enforce backoff after a temporary SMTP/login rejection (stops browser/cron retry storms)
  if (
    currentJob.status === "queued" &&
    currentJob.error_message &&
    elapsedSinceUpdateMs < ERROR_BACKOFF_MS
  ) {
    return { active: true, doneBatch: false, waitingCooldown: true };
  }

  // Batch cooldown check: after every SEND_BATCH (500) emails, pause for the configured duration
  const cooldownSeconds = currentJob.batch_cooldown_seconds ?? DEFAULT_BATCH_COOLDOWN_SECONDS;
  const isAtBatchBoundary = startIdx > 0 && startIdx % SEND_BATCH === 0;

  if (isAtBatchBoundary && cooldownSeconds > 0 && elapsedSinceUpdateMs < cooldownSeconds * 1000) {
    return { active: true, doneBatch: false, waitingCooldown: true };
  }

  // Distributed lease check: back off if another worker instance is actively mid-send
  if (currentJob.status === "running" && elapsedSinceUpdateMs < LEASE_LOCK_MS) {
    return { active: true, doneBatch: false };
  }

  // If all recipients have been processed, finish cleanly
  if (startIdx >= currentJob.recipients.length) {
    await senderSupabaseAdmin
      .from("sender_jobs")
      .update({
        status: "finished",
        smtp_password: null,
        error_message: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);
    await syncWorkerSchedule();
    return { active: false, doneBatch: true };
  }

  // Calculate boundary for the current SEND_BATCH group
  const groupEnd = Math.min(
    currentJob.recipients.length,
    startIdx + (SEND_BATCH - (startIdx % SEND_BATCH)),
  );

  const chunkEnd = Math.min(groupEnd, startIdx + CHUNK_SIZE);
  const batch = currentJob.recipients.slice(startIdx, chunkEnd);

  if (batch.length === 0) {
    await senderSupabaseAdmin
      .from("sender_jobs")
      .update({
        status: "finished",
        smtp_password: null,
        error_message: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);
    await syncWorkerSchedule();
    return { active: false, doneBatch: true };
  }

  // Compare-and-swap claim so overlapping cron/browser/self-chain requests never duplicate a batch
  const { data: claimed, error: claimError } = await senderSupabaseAdmin
    .from("sender_jobs")
    .update({
      status: "running",
      updated_at: new Date().toISOString(),
    })
    .eq("id", currentJob.id)
    .eq("status", currentJob.status)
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
      authMethod: currentJob.auth_method ?? "plain",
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

    const existingOutcomes: SenderOutcome[] = currentJob.outcomes ?? [];
    let runningNextIndex = startIdx;
    let runningSentCount = currentJob.sent_count;
    let runningFailedCount = currentJob.failed_count;
    let lastFlushAt = Date.now();
    const runningNewOutcomes: SendResult[] = [];

    const deadline = Date.now() + stepBudgetMs;
    const stopReserveMs = Math.min(1200, Math.max(300, Math.floor(stepBudgetMs * 0.1)));
    const socketTimeoutMs = Math.min(15_000, Math.max(2_500, stepBudgetMs - 400));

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

        const now = Date.now();
        const isFinishedNow = runningNextIndex >= currentJob.recipients.length;
        const isBatchEnd = idx === batch.length - 1;
        const isFlushInterval = (idx + 1) % FLUSH_INTERVAL === 0;
        const isFlushDue = now - lastFlushAt >= FLUSH_MAX_AGE_MS;

        if (isFinishedNow || isBatchEnd || isFlushInterval || isFlushDue) {
          lastFlushAt = now;
          await senderSupabaseAdmin
            .from("sender_jobs")
            .update({
              next_index: runningNextIndex,
              sent_count: runningSentCount,
              failed_count: runningFailedCount,
              outcomes: [...existingOutcomes, ...runningNewOutcomes],
              error_message: null,
              status: isFinishedNow ? "finished" : "running",
              smtp_password: isFinishedNow ? null : currentJob.smtp_password,
              updated_at: new Date(now).toISOString(),
            })
            .eq("id", currentJob.id);
        }
      },
      {
        shouldStop: () => Date.now() >= deadline - stopReserveMs,
        timeoutMs: socketTimeoutMs,
      },
    );

    // Retry temporary SMTP/login/connection errors after a 30s backoff instead of failing the job
    if (batchResult.error && runningNewOutcomes.length === 0) {
      await senderSupabaseAdmin
        .from("sender_jobs")
        .update({
          status: "queued",
          error_message: `Temporary server notice: ${batchResult.error} Retrying in 30 seconds...`,
          updated_at: new Date().toISOString(),
        })
        .eq("id", currentJob.id);

      return { active: true, doneBatch: false, waitingCooldown: true };
    }

    const isDoneJob = runningNextIndex >= currentJob.recipients.length;

    if (isDoneJob) {
      await senderSupabaseAdmin
        .from("sender_jobs")
        .update({
          next_index: runningNextIndex,
          sent_count: runningSentCount,
          failed_count: runningFailedCount,
          outcomes: [...existingOutcomes, ...runningNewOutcomes],
          status: "finished",
          error_message: null,
          smtp_password: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", currentJob.id);

      await syncWorkerSchedule();
      return { active: false, doneBatch: true };
    }

    const reachedCooldown = runningNextIndex > 0 && runningNextIndex % SEND_BATCH === 0;

    // Reset status to "queued" so the next chunk or worker iteration starts immediately
    await senderSupabaseAdmin
      .from("sender_jobs")
      .update({
        next_index: runningNextIndex,
        sent_count: runningSentCount,
        failed_count: runningFailedCount,
        outcomes: [...existingOutcomes, ...runningNewOutcomes],
        error_message: null,
        status: "queued",
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);

    return {
      active: true,
      doneBatch: runningNewOutcomes.length > 0,
      waitingCooldown: reachedCooldown,
    };
  } catch (err) {
    console.error("Sender chunk execution error:", err);
    await senderSupabaseAdmin
      .from("sender_jobs")
      .update({
        status: "queued",
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);
    return { active: true, doneBatch: false };
  } finally {
    activeJobsInFlight.delete(currentJob.id);
  }
}

/**
 * Runs sender work within the specified time budget.
 * Loops chunks while budget permits, stopping immediately when a batch cooldown boundary is reached.
 */
export async function runSenderJobStep(opts?: { budgetMs?: number; jobId?: string }): Promise<{
  active: boolean;
  doneBatch: boolean;
  waitingCooldown?: boolean;
}> {
  const budgetMs = opts?.budgetMs ?? 45_000;
  const deadline = Date.now() + budgetMs;

  let lastResult = await processSingleBatch(budgetMs, opts?.jobId);

  while (
    lastResult.active &&
    lastResult.doneBatch &&
    !lastResult.waitingCooldown &&
    Date.now() < deadline - 1200
  ) {
    const remaining = Math.max(1200, deadline - Date.now() - 200);
    lastResult = await processSingleBatch(remaining, opts?.jobId);
  }

  return lastResult;
}
