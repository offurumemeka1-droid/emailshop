import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { verifierSupabaseAdmin as supabaseAdmin } from "./verifier-db.server";
import { runVerifierJobStep } from "./verifier-jobs.server";
import type { VerifierJobRow } from "./verifier-db.server";
import { verifyEmailList } from "./verify.server";
import { ensureWorkerActive, syncWorkerSchedule } from "./worker-schedule.server";

const verifyInput = z.object({ emails: z.array(z.string().max(320)).min(1).max(25) });

/** Direct batch verifier used for quick inline checks */
export const verifyEmails = createServerFn({ method: "POST" })
  .inputValidator((d) => verifyInput.parse(d))
  .handler(async ({ data }) => verifyEmailList(data.emails));

const startJobInput = z.object({
  ownerKey: z.string().min(1),
  emails: z.array(z.string().max(320)).min(1).max(100_000),
});

/** Starts a background verification job for the user */
export const startVerifierJob = createServerFn({ method: "POST" })
  .inputValidator((d) => startJobInput.parse(d))
  .handler(async ({ data }) => {
    // 1. Cancel any active verifier jobs for this visitor
    await supabaseAdmin
      .from("verifier_jobs")
      .update({ status: "stopped", updated_at: new Date().toISOString() })
      .eq("owner_key", data.ownerKey)
      .in("status", ["queued", "running"]);

    // 2. Insert the new job
    const { data: job, error } = await supabaseAdmin
      .from("verifier_jobs")
      .insert({
        owner_key: data.ownerKey,
        status: "queued",
        emails: data.emails,
        total_emails: data.emails.length,
        next_index: 0,
        valid_count: 0,
        risky_count: 0,
        invalid_count: 0,
        unknown_count: 0,
        results: [],
        error_message: null,
      })
      .select("id")
      .single();

    if (error || !job) {
      throw new Error("Could not start background verification job.");
    }

    // 3. Immediately wake the background worker schedule so it continues if the tab closes
    await ensureWorkerActive();

    // 4. Process an initial slice right away (up to 8 seconds budget)
    await runVerifierJobStep({ budgetMs: 8000 }).catch(() => {});

    return { jobId: job.id };
  });

const ownerInput = z.object({ ownerKey: z.string().min(1) });

/** Gets the visitor's most recent verifier job */
export const getActiveVerifierJob = createServerFn({ method: "POST" })
  .inputValidator((d) => ownerInput.parse(d))
  .handler(async ({ data }) => {
    const { data: job } = await supabaseAdmin
      .from("verifier_jobs")
      .select(
        "id, status, total_emails, next_index, valid_count, risky_count, invalid_count, unknown_count, results, error_message, created_at, updated_at",
      )
      .eq("owner_key", data.ownerKey)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    return job as (Omit<VerifierJobRow, "emails" | "owner_key"> & { next_index: number }) | null;
  });

/** Triggers an immediate verification step while the visitor has the site open */
export const nudgeVerifierProcessor = createServerFn({ method: "POST" })
  .inputValidator((d) => ownerInput.parse(d))
  .handler(async () => {
    return runVerifierJobStep({ budgetMs: 6000 });
  });

const jobIdInput = z.object({
  ownerKey: z.string().min(1),
  jobId: z.string().uuid(),
});

/** Stops an active verifier job */
export const stopVerifierJob = createServerFn({ method: "POST" })
  .inputValidator((d) => jobIdInput.parse(d))
  .handler(async ({ data }) => {
    await supabaseAdmin
      .from("verifier_jobs")
      .update({ status: "stopped", updated_at: new Date().toISOString() })
      .eq("id", data.jobId)
      .eq("owner_key", data.ownerKey);

    await syncWorkerSchedule();
    return { ok: true };
  });

/** Clears a finished/stopped verifier job */
export const clearVerifierJob = createServerFn({ method: "POST" })
  .inputValidator((d) => jobIdInput.parse(d))
  .handler(async ({ data }) => {
    await supabaseAdmin
      .from("verifier_jobs")
      .delete()
      .eq("id", data.jobId)
      .eq("owner_key", data.ownerKey);

    await syncWorkerSchedule();
    return { ok: true };
  });
