import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { DEFAULT_BATCH_COOLDOWN_SECONDS, letterSchema, SEND_BATCH, smtpSchema } from "./mail";
import { sendLetters } from "./smtp.server";
import { runSenderJobStep } from "./sender-jobs.server";
import { ensureWorkerActive, syncWorkerSchedule } from "./worker-schedule.server";

const batchInput = z.object({
  smtp: smtpSchema,
  letter: letterSchema,
  recipients: z.array(z.string().email().max(320)).min(1).max(SEND_BATCH),
  pauseMs: z.number().min(0).max(5000),
});

/** Direct one-batch send (used by single test emails). */
export const sendLetterBatch = createServerFn({ method: "POST" })
  .inputValidator((d) => batchInput.parse(d))
  .handler(async ({ data }) => sendLetters(data.smtp, data.letter, data.recipients, data.pauseMs));

const startJobInput = z.object({
  ownerKey: z.string().min(1),
  smtp: smtpSchema,
  letter: letterSchema,
  recipients: z.array(z.string().email().max(320)).min(1),
  pauseMs: z.number().min(0).max(5000),
  batchCooldownSeconds: z.number().int().min(0).max(3600).default(DEFAULT_BATCH_COOLDOWN_SECONDS),
});

/** Creates a background sender job, activates background worker, and begins execution. */
export const startSenderJob = createServerFn({ method: "POST" })
  .inputValidator((d) => startJobInput.parse(d))
  .handler(async ({ data }) => {
    // 1. Cancel any active job for this visitor first
    await supabaseAdmin
      .from("sender_jobs")
      .update({ status: "stopped", smtp_password: null, updated_at: new Date().toISOString() })
      .eq("owner_key", data.ownerKey)
      .in("status", ["queued", "running"]);

    // 2. Insert new job with batch cooldown configured
    const { data: job, error } = await supabaseAdmin
      .from("sender_jobs")
      .insert({
        owner_key: data.ownerKey,
        status: "queued",
        smtp_host: data.smtp.host,
        smtp_port: data.smtp.port,
        smtp_security: data.smtp.security,
        smtp_username: data.smtp.username,
        smtp_password: data.smtp.password,
        from_name: data.smtp.fromName,
        from_email: data.smtp.fromEmail,
        reply_to: data.smtp.replyTo,
        subject: data.letter.subject,
        html: data.letter.html,
        text: data.letter.text,
        email_url: data.letter.emailUrl,
        pause_ms: data.pauseMs,
        batch_cooldown_seconds: data.batchCooldownSeconds,
        recipients: data.recipients,
        total_recipients: data.recipients.length,
        next_index: 0,
      })
      .select("id")
      .single();

    if (error || !job) throw new Error("Could not create sending job.");

    // 3. Ensure the automated background schedule is awake
    await ensureWorkerActive();

    // 4. Fire first batch immediately with a 30s budget
    void runSenderJobStep({ budgetMs: 30000 }).catch((err) => {
      console.error("Initial sender batch error:", err);
    });

    return { jobId: job.id };
  });

/** Fetches the latest sender job and progress for a visitor (never returns credentials). */
export const getActiveSenderJob = createServerFn({ method: "GET" })
  .inputValidator((d: { ownerKey: string }) => d)
  .handler(async ({ data }) => {
    const { data: job } = await supabaseAdmin
      .from("sender_jobs")
      .select(
        "id, status, total_recipients, next_index, batch_cooldown_seconds, sent_count, failed_count, error_message, outcomes, created_at, updated_at",
      )
      .eq("owner_key", data.ownerKey)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    return job;
  });

/** Nudge the background sender processor (called while the site is open). */
export const nudgeSenderProcessor = createServerFn({ method: "POST" })
  .handler(async () => {
    return runSenderJobStep({ budgetMs: 15000 });
  });

/** Halts a running sender job. */
export const stopSenderJob = createServerFn({ method: "POST" })
  .inputValidator((d: { ownerKey: string; jobId: string }) => d)
  .handler(async ({ data }) => {
    await supabaseAdmin
      .from("sender_jobs")
      .update({ status: "stopped", smtp_password: null, updated_at: new Date().toISOString() })
      .eq("id", data.jobId)
      .eq("owner_key", data.ownerKey);

    await syncWorkerSchedule();
    return { ok: true };
  });

/** Deletes or clears finished sender logs. */
export const clearSenderJob = createServerFn({ method: "POST" })
  .inputValidator((d: { ownerKey: string; jobId: string }) => d)
  .handler(async ({ data }) => {
    await supabaseAdmin
      .from("sender_jobs")
      .delete()
      .eq("id", data.jobId)
      .eq("owner_key", data.ownerKey);

    return { ok: true };
  });
