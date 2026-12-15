import { supabaseAdmin } from "@/integrations/supabase/client.server";

/**
 * Checks all background queues (extraction, sender, verifier).
 * Keeps the background cron worker active if any tasks are queued or running,
 * and deactivates it only when all queues are completely finished.
 */
export async function syncWorkerSchedule(): Promise<boolean> {
  try {
    // 1. Check for active extraction jobs
    const { count: extractionCount } = await supabaseAdmin
      .from("extraction_jobs")
      .select("*", { count: "exact", head: true })
      .in("status", ["queued", "running"]);

    // 2. Check for active sender jobs
    const { count: senderCount } = await supabaseAdmin
      .from("sender_jobs")
      .select("*", { count: "exact", head: true })
      .in("status", ["queued", "running"]);

    // 3. Check for active verifier jobs (if table exists)
    const { count: verifierCount } = await supabaseAdmin
      .from("verifier_jobs")
      .select("*", { count: "exact", head: true })
      .in("status", ["queued", "running"])
      .catch(() => ({ count: 0 }));

    const isAnyActive =
      (extractionCount ?? 0) > 0 ||
      (senderCount ?? 0) > 0 ||
      (verifierCount ?? 0) > 0;

    await supabaseAdmin.rpc("set_extraction_worker", { p_active: isAnyActive });
    return isAnyActive;
  } catch (err) {
    console.error("Failed to sync background worker schedule:", err);
    return false;
  }
}

/** Immediately wakes the background worker schedule. */
export async function ensureWorkerActive(): Promise<void> {
  try {
    await supabaseAdmin.rpc("set_extraction_worker", { p_active: true });
  } catch (err) {
    console.error("Failed to wake background worker:", err);
  }
}
