import { createFileRoute } from "@tanstack/react-router";
import { authenticateCronRequest } from "@/integrations/supabase/cron-auth";

// Scheduled nudge that keeps extraction runs moving while nobody has the site open.
export const Route = createFileRoute("/api/public/jobs/process")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const authFailure = await authenticateCronRequest(request);
        if (authFailure) return authFailure;

        const { runExtractionStep } = await import("@/lib/jobs.server");
        // The scheduler only waits a few seconds, so do one small piece of work per call.
        const result = await runExtractionStep({ budgetMs: 0, pageTimeoutMs: 2500, batch: 4 });
        return Response.json({ success: true, running: result.running });
      },
    },
  },
});
