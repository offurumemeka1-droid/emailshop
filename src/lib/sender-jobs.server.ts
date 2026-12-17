import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { DEFAULT_BATCH_COOLDOWN_SECONDS, SEND_BATCH, type Letter, type SmtpSettings } from "./mail";
import { sendLetters } from "./smtp.server";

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

// In-process lock to guard against overlapping invocations on the same server instance
const activeJobsInFlight = new Set<string>();

// Distributed lease lock: if a job was updated within the last 45s and is actively sending,
// concurrent workers back off so they do not open conflicting SMTP sessions.
const LEASE_LOCK_MS = 45_000;

// Process larger chunks to reduce SMTP reconnects and server-call overhead.
// Stay below the 50-recipient provider boundary for each SMTP connection.
const PROCESS_CHUNK_SIZE = 25;

/** Executes one atomic batch of emails for the oldest active sender job. */
async function processSingleBatch(jobId?: string): Promise<{ active: boolean; doneBatch: boolean; waitingCooldown?: boolean }> {
  // Process only the requested job when an ID is supplied; otherwise process the oldest active job.
  let jobQuery = supabaseAdmin
    .from("sender_jobs")
    .select("*")
    .in("status", ["queued", "running"]);
  if (jobId) jobQuery = jobQuery.eq("id", jobId);
  const { data: job, error } = await jobQuery
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error || !job) {


    return { active: false, doneBatch: false };
  }

  const currentJob = job as SenderJobRow;

  // Check if stopped or missing credentials
  if (currentJob.status === "stopped") {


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


    return { active: false, doneBatch: false };
  }

  // Prevent duplicate execution on the same server instance
  if (activeJobsInFlight.has(currentJob.id)) {
    return { active: true, doneBatch: false };
  }

  const startIdx = currentJob.next_index;

  // Enforce at least 1 minute after each 50 attempted recipients.
  const cooldownSeconds = Math.max(
    DEFAULT_BATCH_COOLDOWN_SECONDS,
    currentJob.batch_cooldown_seconds ?? DEFAULT_BATCH_COOLDOWN_SECONDS,
  );
  if (startIdx > 0 && startIdx % SEND_BATCH === 0 && cooldownSeconds > 0 && currentJob.updated_at) {
    const elapsedMs = Date.now() - new Date(currentJob.updated_at).getTime();
    const cooldownMs = cooldownSeconds * 1000;
    if (elapsedMs < cooldownMs) {
      // Cooldown still active: back off and wait for next tick/schedule run
      return { active: true, doneBatch: false, waitingCooldown: true };
    }
  }

  // Distributed lease check: if running and updated recently, another worker is actively sending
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


    return { active: false, doneBatch: true };
  }

  const batch = currentJob.recipients.slice(startIdx, startIdx + PROCESS_CHUNK_SIZE);
  if (batch.length === 0) {
    await supabaseAdmin
      .from("sender_jobs")
      .update({
        status: "finished",
        smtp_password: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);


    return { active: false, doneBatch: true };
  }

  // Renew lease lock at current index so concurrent workers see this job as occupied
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

    // Send batch over SMTP connection
    const batchResult = await sendLetters(smtp, letter, batch, currentJob.pause_ms);
    const outcomes = batchResult.error
      ? batch.map((email) => ({ email, ok: false, error: batchResult.error ?? "Connection failed." }))
      : batchResult.results;

    const newlySent = outcomes.filter((o) => o.ok).length;
    const newlyFailed = outcomes.length - newlySent;
    const newIndex = startIdx + outcomes.length;
    const isFinished = newIndex >= currentJob.recipients.length || Boolean(batchResult.error);

    // Fetch refreshed row to append outcomes cleanly
    const { data: refreshedJob } = await supabaseAdmin
      .from("sender_jobs")
      .select("outcomes, sent_count, failed_count, status")
      .eq("id", currentJob.id)
      .single();

    if (!refreshedJob || refreshedJob.status === "stopped") {


      return { active: false, doneBatch: true };
    }

    const existingOutcomes = (refreshedJob?.outcomes as Array<{ email: string; ok: boolean; error?: string }>) || [];
    const updatedOutcomes = [...existingOutcomes, ...outcomes];
    const updatedSent = (refreshedJob?.sent_count ?? 0) + newlySent;
    const updatedFailed = (refreshedJob?.failed_count ?? 0) + newlyFailed;

    // Atomically commit progress, outcomes, and next_index together
    await supabaseAdmin
      .from("sender_jobs")
      .update({
        next_index: newIndex,
        sent_count: updatedSent,
        failed_count: updatedFailed,
        outcomes: updatedOutcomes,
        status: isFinished ? (batchResult.error ? "failed" : "finished") : "queued",
        error_message: batchResult.error ?? null,
        smtp_password: isFinished ? null : currentJob.smtp_password,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);

    if (isFinished) {


    }

    return { active: !isFinished, doneBatch: true };
  } catch (err) {
    console.error("Sender batch execution caught error:", err);
    const failError = err instanceof Error ? err.message : "SMTP send error occurred.";
    const fallbackOutcomes = batch.map((email) => ({ email, ok: false, error: failError }));
    const newIndex = startIdx + batch.length;
    const isFinished = newIndex >= currentJob.recipients.length;

    const { data: refreshedJob } = await supabaseAdmin
      .from("sender_jobs")
      .select("outcomes, sent_count, failed_count")
      .eq("id", currentJob.id)
      .maybeSingle();

    const existingOutcomes = (refreshedJob?.outcomes as Array<{ email: string; ok: boolean; error?: string }>) || [];

    await supabaseAdmin
      .from("sender_jobs")
      .update({
        next_index: newIndex,
        failed_count: (refreshedJob?.failed_count ?? 0) + batch.length,
        outcomes: [...existingOutcomes, ...fallbackOutcomes],
        status: isFinished ? "finished" : "queued",
        error_message: failError,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);

    if (isFinished) {


    }

    return { active: !isFinished, doneBatch: true };
  } finally {
    activeJobsInFlight.delete(currentJob.id);
  }
}

/**
 * Process successive chunks in one foreground-triggered request, up to the
 * requested time budget. The browser still nudges the job; no background worker
 * is introduced. A single chunk is allowed to finish before the budget is checked.
 */
export async function runSenderJobStep(opts?: {
  jobId?: string;
  budgetMs?: number;
}): Promise<{ active: boolean; doneBatch: boolean }> {
  const budgetMs = Math.max(1_000, Math.min(opts?.budgetMs ?? 15_000, 20_000));
  const deadline = Date.now() + budgetMs;

  let result = await processSingleBatch(opts?.jobId);
  while (result.active && result.doneBatch && Date.now() < deadline) {
    result = await processSingleBatch(opts?.jobId);
  }

  return { active: result.active, doneBatch: result.doneBatch };
}
