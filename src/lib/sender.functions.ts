
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { supabaseAdmin } from "@/integrations/supabase/client.server";

import {
  DEFAULT_BATCH_COOLDOWN_SECONDS,
  letterSchema,
  SEND_BATCH,
  smtpSchema,
} from "./mail";

import { sendLetters } from "./smtp.server";
import { runSenderJobStep } from "./sender-jobs.server";
import {
  ensureWorkerActive,
  syncWorkerSchedule,
} from "./worker-schedule.server";

const batchInput = z.object({
  smtp: smtpSchema,
  letter: letterSchema,
  recipients: z.array(z.string().email().max(320)).min(1).max(SEND_BATCH),
  pauseMs: z.number().min(0).max(5000),
});

export const sendLetterBatch = createServerFn({
  method: "POST",
})
  .inputValidator((d) => batchInput.parse(d))
  .handler(async ({ data }) => {
    return sendLetters(
      data.smtp,
      data.letter,
      data.recipients,
      data.pauseMs,
    );
  });

const startJobInput = z.object({
  ownerKey: z.string().min(1),
  smtp: smtpSchema,
  letter: letterSchema,
  recipients: z.array(z.string().email().max(320)).min(1),
  pauseMs: z.number().min(0).max(5000),
  batchCooldownSeconds: z.number()
    .int()
    .min(0)
    .max(3600)
    .default(DEFAULT_BATCH_COOLDOWN_SECONDS),
});

/**
 * Creates a sender job.
 */
export const startSenderJob = createServerFn({
  method: "POST",
})
  .inputValidator((d) => startJobInput.parse(d))
  .handler(async ({ data }) => {

    // Normalize and remove duplicate addresses.
    const recipients = [
      ...new Set(
        data.recipients.map((email) =>
          email.trim().toLowerCase()
        ),
      ),
    ];

    if (!recipients.length) {
      throw new Error("No valid recipients supplied.");
    }

    // Stop previous active jobs for this owner.
    const { error: stopError } = await supabaseAdmin
      .from("sender_jobs")
      .update({
        status: "stopped",
        smtp_password: null,
        updated_at: new Date().toISOString(),
      })
      .eq("owner_key", data.ownerKey)
      .in("status", ["queued", "running"]);

    if (stopError) {
      console.error("Previous job cancellation failed:", stopError);

      throw new Error(
        `Could not prepare sender: ${stopError.message}`,
      );
    }

    // Create new sender job.
    const { data: job, error } = await supabaseAdmin
      .from("sender_jobs")
      .insert({
        owner_key: data.ownerKey,
        status: "queued",

        smtp_host: data.smtp.host,
        smtp_port: data.smtp.port,
        smtp_security: data.smtp.security,

        // FIX: This required database column was missing.
        auth_method: data.smtp.authMethod ?? "plain",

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

        recipients,
        total_recipients: recipients.length,

        next_index: 0,
        sent_count: 0,
        failed_count: 0,

        outcomes: [],
        error_message: null,

        updated_at: new Date().toISOString(),
      })
      .select("id")
      .single();

    // Report the actual database error.
    if (error || !job) {
      console.error("Sender job creation error:", error);

      throw new Error(
        `Could not create sending job: ${
          error?.message ?? "No job returned by database"
        } ${
          error?.details ?? ""
        } ${
          error?.hint ?? ""
        } ${
          error?.code ? `Code: ${error.code}` : ""
        }`,
      );
    }

    // Activate background worker.
    try {
      await ensureWorkerActive();
    } catch (workerError) {
      console.error(
        "Sender worker activation failed:",
        workerError,
      );
    }

    // Start initial processing.
    void runSenderJobStep({
      budgetMs: 30000,
    }).catch((err) => {
      console.error("Initial sender execution error:", err);
    });

    return {
      jobId: job.id,
      status: "queued",
      totalRecipients: recipients.length,
    };
  });

/**
 * Get latest sender job.
 */
export const getActiveSenderJob = createServerFn({
  method: "GET",
})
  .inputValidator((d: { ownerKey: string }) =>
    z.object({
      ownerKey: z.string().min(1),
    }).parse(d)
  )
  .handler(async ({ data }) => {

    const { data: job, error } = await supabaseAdmin
      .from("sender_jobs")
      .select(`
        id,
        status,
        total_recipients,
        next_index,
        batch_cooldown_seconds,
        sent_count,
        failed_count,
        error_message,
        outcomes,
        created_at,
        updated_at
      `)
      .eq("owner_key", data.ownerKey)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error("Sender job retrieval error:", error);
      throw new Error(`Could not retrieve sender job: ${error.message}`);
    }

    return job;
  });

/**
 * Manually trigger sender processing.
 */
export const nudgeSenderProcessor = createServerFn({
  method: "POST",
})
  .handler(async () => {
    return runSenderJobStep({
      budgetMs: 15000,
    });
  });

/**
 * Stop sender job.
 */
export const stopSenderJob = createServerFn({
  method: "POST",
})
  .inputValidator((d: { ownerKey: string; jobId: string }) =>
    z.object({
      ownerKey: z.string().min(1),
      jobId: z.string().uuid(),
    }).parse(d)
  )
  .handler(async ({ data }) => {

    const { error } = await supabaseAdmin
      .from("sender_jobs")
      .update({
        status: "stopped",
        smtp_password: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", data.jobId)
      .eq("owner_key", data.ownerKey);

    if (error) {
      throw new Error(`Could not stop sender job: ${error.message}`);
    }

    await syncWorkerSchedule();

    return { ok: true };
  });

/**
 * Clear sender job.
 */
export const clearSenderJob = createServerFn({
  method: "POST",
})
  .inputValidator((d: { ownerKey: string; jobId: string }) =>
    z.object({
      ownerKey: z.string().min(1),
      jobId: z.string().uuid(),
    }).parse(d)
  )
  .handler(async ({ data }) => {

    const { error } = await supabaseAdmin
      .from("sender_jobs")
      .delete()
      .eq("id", data.jobId)
      .eq("owner_key", data.ownerKey);

    if (error) {
      throw new Error(`Could not clear sender job: ${error.message}`);
    }

    return { ok: true };
  });
