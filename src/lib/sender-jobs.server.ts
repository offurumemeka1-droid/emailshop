import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { SEND_BATCH, type Letter, type SmtpSettings } from "./mail";
import { sendLetters } from "./smtp.server";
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

/** Executes one atomic batch of emails for the oldest active sender job. */
async function processSingleBatch(): Promise<{ active: boolean; doneBatch: boolean }> {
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

  // Prevent duplicate execution for this job within the same server process
  if (activeJobsInFlight.has(currentJob.id)) {
    return { active: true, doneBatch: false };
  }

  const startIdx = currentJob.next_index;
  const batch = currentJob.recipients.slice(startIdx, startIdx + SEND_BATCH);

  if (batch.length === 0 || startIdx >= currentJob.recipients.length) {
    // All recipients processed; mark finished and purge password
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

  const newIndex = startIdx + batch.length;

  // ATOMIC RESERVATION:
  // Immediately advance next_index in database before opening SMTP.
  // The .eq("next_index", startIdx) ensures concurrent invocations match 0 rows and exit.
  const { data: claimed, error: claimError } = await supabaseAdmin
    .from("sender_jobs")
    .update({
      status: "running",
      next_index: newIndex,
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

    // Send batch over SMTP with configured pause
    const batchResult = await sendLetters(smtp, letter, batch, currentJob.pause_ms);
    const outcomes = batchResult.error
      ? batch.map((email) => ({ email, ok: false, error: batchResult.error ?? "Connection failed." }))
      : batchResult.results;

    const newlySent = outcomes.filter((o) => o.ok).length;
    const newlyFailed = outcomes.length - newlySent;
    const isFinished = newIndex >= currentJob.recipients.length || Boolean(batchResult.error);

    // Fetch refreshed row to append outcomes cleanly
    const { data: refreshedJob } = await supabaseAdmin
      .from("sender_jobs")
      .select("outcomes, sent_count, failed_count")
      .eq("id", currentJob.id)
      .single();

    const existingOutcomes = (refreshedJob?.outcomes as Array<{ email: string; ok: boolean; error?: string }>) || [];
    const updatedOutcomes = [...existingOutcomes, ...outcomes];
    const updatedSent = (refreshedJob?.sent_count ?? currentJob.sent_count) + newlySent;
    const updatedFailed = (refreshedJob?.failed_count ?? currentJob.failed_count) + newlyFailed;

    await supabaseAdmin
      .from("sender_jobs")
      .update({
        sent_count: updatedSent,
        failed_count: updatedFailed,
        outcomes: updatedOutcomes,
        status: isFinished ? (batchResult.error ? "failed" : "finished") : "running",
        error_message: batchResult.error ?? null,
        smtp_password: isFinished ? null : currentJob.smtp_password,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);

    if (isFinished) {
      await syncWorkerSchedule();
    }

    return { active: !isFinished, doneBatch: true };
  } finally {
    activeJobsInFlight.delete(currentJob.id);
  }
}

/**
 * Runs sender work with an optional time budget (in milliseconds).
 * When running in the background, it loops through batches until either
 * the budget expires or the queue completes.
 */
export async function runSenderJobStep(opts?: { budgetMs?: number }): Promise<{ active: boolean; doneBatch: boolean }> {
  const budgetMs = opts?.budgetMs ?? 0;
  const deadline = Date.now() + budgetMs;

  let lastResult = await processSingleBatch();

  // If budget was provided, continue processing subsequent batches while time remains
  while (lastResult.active && lastResult.doneBatch && Date.now() < deadline) {
    lastResult = await processSingleBatch();
  }

  return lastResult;
}
