import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/sender-worker")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const expectedSecret = process.env["SENDER_WORKER_SECRET"];
        const suppliedSecret = request.headers.get("authorization")?.replace(/^Bearer\\s+/i, "");

        if (!expectedSecret || !suppliedSecret || suppliedSecret !== expectedSecret) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }

        try {
          // Import server-only code inside the handler so SMTP credentials and the
          // Supabase service-role client never enter the browser bundle.
          const { runSenderJobStep } = await import("@/lib/sender-jobs.server");
          const result = await runSenderJobStep();
          return Response.json({ ok: true, ...result });
        } catch (error) {
          console.error("[sender-worker] Processing failed:", error);
          return Response.json(
            { ok: false, error: "Sender worker failed. Check server logs." },
            { status: 500 },
          );
        }
      },
    },
  },
});
