import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { senderSupabaseAdmin } from "./sender-db.server";
import { verifierSupabaseAdmin } from "./verifier-db.server";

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
    let senderCount = 0;
    try {
      const { count } = await senderSupabaseAdmin
        .from("sender_jobs")
        .select("*", { count: "exact", head: true })
        .in("status", ["queued", "running"]);
      senderCount = count ?? 0;
    } catch {
      senderCount = 0;
    }

    // 3. Check for active verifier jobs
    let verifierCount = 0;
    try {
      const { count } = await verifierSupabaseAdmin
        .from("verifier_jobs")
        .select("*", { count: "exact", head: true })
        .in("status", ["queued", "running"]);
      verifierCount = count ?? 0;
    } catch {
      verifierCount = 0;
    }

    const isAnyActive = (extractionCount ?? 0) > 0 || senderCount > 0 || verifierCount > 0;

    const { error: scheduleError } = await supabaseAdmin.rpc("set_extraction_worker", {
      p_active: isAnyActive,
    });
    if (scheduleError) throw scheduleError;
    return isAnyActive;
  } catch (err) {
    console.error("Failed to sync background worker schedule:", err);
    return false;
  }
}

/** Immediately wakes the background worker schedule. */
export async function ensureWorkerActive(): Promise<void> {
  const { error } = await supabaseAdmin.rpc("set_extraction_worker", { p_active: true });
  if (error) {
    console.error("Failed to wake background worker:", error);
    throw new Error(`Background worker could not be activated: ${error.message}`);
  }
}
