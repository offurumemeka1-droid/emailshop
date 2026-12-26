import { createFileRoute } from "@tanstack/react-router";
import { authenticateCronRequest } from "@/integrations/supabase/cron-auth";

// Scheduled worker that keeps sender, verifier, and extraction runs moving in the background.
// Runs sender first under pg_net's 5-second timeout and dispatches the next step reliably.
export const Route = createFileRoute("/api/public/jobs/process")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const authFailure = await authenticateCronRequest(request);
        if (authFailure) return authFailure;

        const tickStart = Date.now();
        const totalBudgetMs = 4_400;

        const { runExtractionStep } = await import("@/lib/jobs.server");
        const { runSenderJobStep } = await import("@/lib/sender-jobs.server");
        const { runVerifierJobStep } = await import("@/lib/verifier-jobs.server");
        const { syncWorkerSchedule } = await import("@/lib/worker-schedule.server");

        // 1. Sender goes first with the bulk of the budget under the 5-second caller timeout
        let senderActive = false;
        let senderWaitingCooldown = false;
        try {
          const sender = await runSenderJobStep({ budgetMs: 3_900 });
          senderActive = sender.active;
          senderWaitingCooldown = Boolean(sender.waitingCooldown);
        } catch (err) {
          console.error("Cron sender step error:", err);
        }

        // 2. Verifier uses remaining budget only when sender isn't using it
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

        // 3. Extraction only runs when sender is idle/cooling down
        let extractionRunning = 0;
        if (!senderActive || senderWaitingCooldown) {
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
        }

        // 4. Synchronize worker schedule state
        const scheduleActive = await syncWorkerSchedule();

        // 5. Kick the next background tick with enough time for the TLS handshake to start
        if ((senderActive && !senderWaitingCooldown) || verifierActive) {
          const secret = process.env["EMAILSHOP_CRON_SECRET"] || process.env["LOVABLE_CRON_SECRET"];
          if (secret) {
            const nextUrl = new URL("/api/public/jobs/process", request.url).href;
            const controller = new AbortController();
            const kickTimer = setTimeout(() => controller.abort(), 800);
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
