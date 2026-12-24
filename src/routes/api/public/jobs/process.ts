import { createFileRoute } from "@tanstack/react-router";
import { authenticateCronRequest } from "@/integrations/supabase/cron-auth";

// Scheduled nudge that keeps extraction, sender, and verifier runs moving while nobody has the site open.
export const Route = createFileRoute("/api/public/jobs/process")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const authFailure = await authenticateCronRequest(request);
        if (authFailure) return authFailure;

        const { runExtractionStep } = await import("@/lib/jobs.server");
        const { runSenderJobStep } = await import("@/lib/sender-jobs.server");
        const { runVerifierJobStep } = await import("@/lib/verifier-jobs.server");
        const { syncWorkerSchedule } = await import("@/lib/worker-schedule.server");

        // 1. Execute background extraction work (minimal budget)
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

        // 2. Execute background sender work with an 18-second budget
        let senderActive = false;
        let senderWaitingCooldown = false;
        try {
          const sender = await runSenderJobStep({ budgetMs: 18000 });
          senderActive = sender.active;
          senderWaitingCooldown = Boolean(sender.waitingCooldown);
        } catch (err) {
          console.error("Cron sender step error:", err);
        }

        // 3. Execute background verifier work with a 15-second budget
        let verifierActive = false;
        try {
          const verifier = await runVerifierJobStep({ budgetMs: 15000 });
          verifierActive = verifier.active;
        } catch (err) {
          console.error("Cron verifier step error:", err);
        }

        // 4. Synchronize worker schedule state
        const scheduleActive = await syncWorkerSchedule();

        // 5. Self-chaining: trigger the next chunk immediately if sender (not cooling down)
        // or verifier still has work, instead of waiting for the 1-minute cron.
        if ((senderActive && !senderWaitingCooldown) || verifierActive) {
          const secret = process.env["EMAILSHOP_CRON_SECRET"] || process.env["LOVABLE_CRON_SECRET"];
          if (secret) {
            const nextUrl = new URL("/api/public/jobs/process", request.url).href;
            void fetch(nextUrl, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${secret}`,
                "Content-Type": "application/json",
              },
            }).catch(() => {});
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
