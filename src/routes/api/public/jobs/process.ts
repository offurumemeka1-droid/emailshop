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

        // 1. Execute background extraction work
        const extraction = await runExtractionStep({ budgetMs: 0, pageTimeoutMs: 2500, batch: 4 });

        // 2. Execute background sender work with a 25-second budget
        const sender = await runSenderJobStep({ budgetMs: 25000 });

        // 3. Execute background verifier work with a 15-second budget
        const verifier = await runVerifierJobStep({ budgetMs: 15000 });

        // 4. Synchronize worker schedule state
        const scheduleActive = await syncWorkerSchedule();

        return Response.json({
          success: true,
          extractionRunning: extraction.running,
          senderActive: sender.active,
          verifierActive: verifier.active,
          scheduleActive,
        });
      },
    },
  },
});
