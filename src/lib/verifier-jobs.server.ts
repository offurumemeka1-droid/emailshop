import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { verifyEmailList } from "./verify.server";
import type { VerifyResult } from "./emails";
import { syncWorkerSchedule } from "./worker-schedule.server";

export type VerifierJobRow = {
  id: string;
  owner_key: string;
  status: "queued" | "running" | "stopped" | "finished" | "failed";
  emails: string[];
  total_emails: number;
  next_index: number;
  valid_count: number;
  risky_count: number;
  invalid_count: number;
  unknown_count: number;
  results: VerifyResult[];
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

const VERIFY_BATCH = 25;
const activeJobsInFlight = new Set<string>();

/** Executes one atomic batch of email verifications for the oldest active job. */
async function processSingleVerifierBatch(): Promise<{ active: boolean; doneBatch: boolean }> {
  // 1. Find the oldest queued or running verifier job
  const { data: job, error } = await (supabaseAdmin as any)
    .from("verifier_jobs")
    .select("*")
    .in("status", ["queued", "running"])
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (error || !job) {
    await syncWorkerSchedule();
    return { active: false, doneBatch: false };
  }

  const currentJob = job as VerifierJobRow;

  if (currentJob.status === "stopped") {
    await syncWorkerSchedule();
    return { active: false, doneBatch: false };
  }

  // In-process lock to guard against overlapping execution on the same server instance
  if (activeJobsInFlight.has(currentJob.id)) {
    return { active: true, doneBatch: false };
  }

  const startIdx = currentJob.next_index;
  const batch = currentJob.emails.slice(startIdx, startIdx + VERIFY_BATCH);

  // If completed, finalize the job
  if (batch.length === 0 || startIdx >= currentJob.emails.length) {
    await (supabaseAdmin as any)
      .from("verifier_jobs")
      .update({
        status: "finished",
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);
    await syncWorkerSchedule();
    return { active: false, doneBatch: true };
  }

  const newIndex = startIdx + batch.length;

  // ATOMIC RESERVATION:
  // Advance next_index with a conditional lock so concurrent workers don't duplicate checks
  const { data: claimed, error: claimError } = await (supabaseAdmin as any)
    .from("verifier_jobs")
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
    // 2. Perform verification on the current batch
    const batchResults = await verifyEmailList(batch);

    // Calculate count deltas for this batch
    let validDelta = 0;
    let riskyDelta = 0;
    let invalidDelta = 0;
    let unknownDelta = 0;

    for (const r of batchResults) {
      if (r.status === "valid") validDelta++;
      else if (r.status === "risky") riskyDelta++;
      else if (r.status === "invalid") invalidDelta++;
      else unknownDelta++;
    }

    // 3. Re-read and append results
    const { data: freshJob } = await (supabaseAdmin as any)
      .from("verifier_jobs")
      .select("results, valid_count, risky_count, invalid_count, unknown_count, status")
      .eq("id", currentJob.id)
      .single();

    if (!freshJob || freshJob.status === "stopped") {
      await syncWorkerSchedule();
      return { active: false, doneBatch: true };
    }

    const mergedResults = [...(freshJob.results ?? []), ...batchResults];
    const isCompleted = newIndex >= currentJob.emails.length;

    await (supabaseAdmin as any)
      .from("verifier_jobs")
      .update({
        status: isCompleted ? "finished" : "running",
        valid_count: (freshJob.valid_count ?? 0) + validDelta,
        risky_count: (freshJob.risky_count ?? 0) + riskyDelta,
        invalid_count: (freshJob.invalid_count ?? 0) + invalidDelta,
        unknown_count: (freshJob.unknown_count ?? 0) + unknownDelta,
        results: mergedResults,
        updated_at: new Date().toISOString(),
      })
      .eq("id", currentJob.id);

    if (isCompleted) {
      await syncWorkerSchedule();
    }

    return { active: !isCompleted, doneBatch: true };
  } catch (err) {
    console.error("Verifier job step failed:", err);
    return { active: true, doneBatch: false };
  } finally {
    activeJobsInFlight.delete(currentJob.id);
  }
}

/**
 * Runs verifier work with an optional time budget (in milliseconds).
 * When running in the background, it loops through batches of 25 emails
 * while time remains so large lists verify rapidly without stalling.
 */
export async function runVerifierJobStep(opts?: { budgetMs?: number }): Promise<{ active: boolean; doneBatch: boolean }> {
  const budgetMs = opts?.budgetMs ?? 0;
  const deadline = Date.now() + budgetMs;

  let lastResult = await processSingleVerifierBatch();

  while (lastResult.active && lastResult.doneBatch && Date.now() < deadline) {
    lastResult = await processSingleVerifierBatch();
  }

  return lastResult;
}
