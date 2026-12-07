<!-- LOVABLE:BEGIN -->
> [!IMPORTANT]
> This project is connected to [Lovable](https://lovable.dev). Avoid rewriting
> published git history — force pushing, or rebasing/amending/squashing commits
> that are already pushed — as it rewrites history on Lovable's side and the
> user will likely lose their project history.
>
> Commits you push to the connected branch sync back to Lovable and show up in
> the editor, so keep the branch in a working state.

## What Lovable manages

Rules outside this block are the project's own. Change the pieces below in
Lovable, not by hand. With the [Lovable MCP](https://mcp.lovable.dev)
connected, `send_message` asks Lovable to do it; otherwise ask the user to
use the editor.

- **Database.** Do not add or edit `supabase/migrations/` or `drizzle/`.
  Ask Lovable to change the schema.
- **Generated files.** Do not edit a file whose header says it is automatically
  generated.
- **AI gateway.** Keep model calls on Lovable's gateway, and keep
  `LOVABLE_API_KEY` out of browser code.
- **Connectors.** Lovable provides native connectors. `list_connectors` shows
  which are enabled; `add_connector` only returns the dashboard link. When a
  connector is enabled, calls go through the connector gateway and need
  `LOVABLE_API_KEY`. When Lovable does not provide one, users can bring their
  own key and store it in Secrets.
- **Secrets.** Lovable manages them. Do not put secret values in the repo.
<!-- LOVABLE:END -->

## Project rules
- Website search tries the free DuckDuckGo search first (src/lib/free-search.server.ts, page parsing in src/lib/ddg.ts) and falls back to the owner's own Firecrawl connection (env var named in `SEARCH_KEY_ENV`, src/lib/jobs.server.ts, via the connector gateway) only when DuckDuckGo refuses. Why: searches should be free where possible and must never draw on workspace credits.
- Emails are verified when a scanned page is recorded (`runPages` → `record_extraction_page` with statuses/reasons), never in a later pass. Why: lists and CSVs are labelled the moment they appear.
- Download/removal rules for runs live in src/lib/runs.ts (client-safe, tested in src/test/runs.test.ts). Why: one place decides what a download contains and when a run is deleted.
- The Extractor shows one box (src/components/email-box.tsx) fed by every search of the visitor; merging and which searches a download removes are decided in src/lib/runs.ts. Why: all extracted emails live in one list.
- The verifier's limit and how extracted emails join its list live in src/lib/verifier-list.ts (list kept in the browser; tested in src/test/runs.test.ts). Why: one place sets the limit and the auto-add rule.
- Sender placeholders ([[-Name-]] and {{name}}) and their per-recipient values are defined in src/lib/mail.ts (`REPLACEMENTS`, `recipientValues`, `fillPlaceholders`), used by both the preview and the send. Why: preview and sent mail must fill identically.
- Sender requests use visitor-provided SMTP settings through sender.functions.ts and smtp.server.ts, with authentication chosen from the server's advertised PLAIN/LOGIN support and no method selector. Why: maintain compatibility without requiring visitors to select a protocol.
- Sender batch sequencing lives in the client-safe sender-queue.ts and never retries automatically. Why: stopping must prevent the next group and uncertain delivery must not cause duplicate sends.
