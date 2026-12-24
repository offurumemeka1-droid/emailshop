import { createFileRoute } from "@tanstack/react-router";
import { authenticateCronRequest } from "@/integrations/supabase/cron-auth";

// Scheduled worker that keeps extraction, sender, and verifier runs moving in the background.
// Keeps total runtime under pg_net's 5-second timeout and dispatches the next step reliably.
export const Route = createFileRoute("/api/public/jobs/process")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const authFailure = await authenticateCronRequest(request);
        if (authFailure) return authFailure;

        const tickStart = Date.now();
        const totalBudgetMs = 4_200;

        const { runExtractionStep } = await import("@/lib/jobs.server");
        const { runSenderJobStep } = await import("@/lib/sender-jobs.server");
        const { runVerifierJobStep } = await import("@/lib/verifier-jobs.server");
        const { syncWorkerSchedule } = await import("@/lib/worker-schedule.server");

        // 1. Extraction (minimal budget so sender/verifier stay responsive)
        let extractionRunning = 0;
        try {
          const extraction = await runExtractionStep({
            budgetMs: 0,
            pageTimeoutMs: 2500,
            batch: 4,
          });
          extractionRunning = extraction.running;
        } catch (err) {
          console.error("Cron extraction step error:", err);
        }

        // 2. Sender gets the bulk of the budget while staying under the 5-second caller timeout
        let senderActive = false;
        let senderWaitingCooldown = false;
        try {
          const senderBudgetMs = Math.max(
            1_500,
            Math.min(3_600, totalBudgetMs - (Date.now() - tickStart)),
          );
          const sender = await runSenderJobStep({ budgetMs: senderBudgetMs });
          senderActive = sender.active;
          senderWaitingCooldown = Boolean(sender.waitingCooldown);
        } catch (err) {
          console.error("Cron sender step error:", err);
        }

        // 3. Verifier uses any remaining time in the tick budget
        let verifierActive = false;
        try {
          const remainingMs = totalBudgetMs - (Date.now() - tickStart);
          if (remainingMs >= 500) {
            const verifier = await runVerifierJobStep({ budgetMs: remainingMs });
            verifierActive = verifier.active;
          }
        } catch (err) {
          console.error("Cron verifier step error:", err);
        }

        // 4. Synchronize worker schedule state
        const scheduleActive = await syncWorkerSchedule();

        // 5. Reliably kick the next background tick before returning so Cloudflare doesn't cancel it
        if ((senderActive && !senderWaitingCooldown) || verifierActive) {
          const secret = process.env["EMAILSHOP_CRON_SECRET"] || process.env["LOVABLE_CRON_SECRET"];
          if (secret) {
            const nextUrl = new URL("/api/public/jobs/process", request.url).href;
            const controller = new AbortController();
            const kickTimer = setTimeout(() => controller.abort(), 300);
            try {
              await fetch(nextUrl, {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${secret}`,
                  "Content-Type": "application/json",
                },
                signal: controller.signal,
              }).catch(() => {});
            } finally {
              clearTimeout(kickTimer);
            }
          }
        }

        return Response.json({
          success: true,
          extractionRunning,
          senderActive,
          senderWaitingCooldown,
          verifierActive,
          scheduleActive,
        });
      },
    },
  },
});
