import { createFileRoute } from "@tanstack/react-router";
import { authenticateCronRequest } from "@/integrations/supabase/cron-auth";

// Scheduled nudge that keeps extraction and sender runs moving while nobody has the site open.
export const Route = createFileRoute("/api/public/jobs/process")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const authFailure = await authenticateCronRequest(request);
        if (authFailure) return authFailure;

        const { runExtractionStep } = await import("@/lib/jobs.server");
        const { runSenderJobStep } = await import("@/lib/sender-jobs.server");

        // Execute background extraction work
        const extraction = await runExtractionStep({ budgetMs: 0, pageTimeoutMs: 2500, batch: 4 });
        
        // Execute background sender work
        const sender = await runSenderJobStep();

        return Response.json({
          success: true,
          extractionRunning: extraction.running,
          senderActive: sender.active,
        });
      },
    },
  },
});
