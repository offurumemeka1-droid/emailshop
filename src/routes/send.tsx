import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { downloadText } from "@/lib/download";
import { emailsFromCsv, isValidEmailSyntax, parseEmailList, toCsv } from "@/lib/emails";
import {
  EMPTY_SMTP,
  fillPlaceholders,
  letterSchema,
  PAUSE_CHOICES,
  PORT_FOR,
  recipientValues,
  SENDER_LIMIT,
  smtpSchema,
  type SmtpSettings,
} from "@/lib/mail";
import {
  clearSenderJob,
  getActiveSenderJob,
  nudgeSenderProcessor,
  sendLetterBatch,
  startSenderJob,
  stopSenderJob,
} from "@/lib/sender.functions";
import { readDraft, readSmtp, readVerifiedRecipients, writeDraft, writeSmtp } from "@/lib/sender-settings";
import { addToListText } from "@/lib/verifier-list";
import { useOwnerKey } from "@/hooks/use-owner-key";

const TITLE = "Email sender — Email Shop";
const DESCRIPTION =
  "Send an HTML letter to your list through your own mail server (SMTP). Runs in the background even after you close the site.";

export const Route = createFileRoute("/send")({
  head: () => ({
    meta: [
      { title: TITLE },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESCRIPTION },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Send,
});

const SAMPLE_HTML = `<div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #1f1f1f;">
  <h1 style="font-size: 22px;">Dear [[-Email-]],</h1>
  <p>We help businesses like yours grow. I'd love to show you how.</p>
  <p><a href="https://example.com" style="background:#e8642c;color:#ffffff;padding:10px 18px;text-decoration:none;display:inline-block;">Book a call</a></p>
  <p style="font-size: 12px; color: #777;">Domain Name: [[-Domain-]]. Reply "no thanks" and we won't write again.</p>
</div>`;

const field =
  "h-11 w-full border-2 border-foreground bg-card px-3 text-sm outline-hidden placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring";
const SECURITY_LABEL: Record<SmtpSettings["security"], string> = {
  ssl: "SSL/TLS",
  starttls: "STARTTLS",
  none: "None",
};

const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

type Outcome = { email: string; ok: boolean; error?: string };

function Send() {
  const ownerKey = useOwnerKey();
  const queryClient = useQueryClient();
  const sendBatch = useServerFn(sendLetterBatch);
  const startJob = useServerFn(startSenderJob);
  const getJob = useServerFn(getActiveSenderJob);
  const nudge = useServerFn(nudgeSenderProcessor);
  const stopJob = useServerFn(stopSenderJob);
  const clearJob = useServerFn(clearSenderJob);

  const [smtp, setSmtp] = useState<SmtpSettings>(EMPTY_SMTP);
  const [remember, setRemember] = useState(false);
  const [subject, setSubject] = useState("");
  const [html, setHtml] = useState(SAMPLE_HTML);
  const [emailUrl, setEmailUrl] = useState("");
  const [text, setText] = useState("");
  const [recipientText, setRecipientText] = useState("");
  const [testTo, setTestTo] = useState("");
  const [pause, setPause] = useState<(typeof PAUSE_CHOICES)[number]>(1);
  const [loaded, setLoaded] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  // Poll active background job
  const jobQuery = useQuery({
    queryKey: ["sender-job", ownerKey],
    queryFn: () => getJob({ data: { ownerKey } }),
    enabled: Boolean(ownerKey),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "running" || status === "queued" ? 2000 : false;
    },
  });

  const activeJob = jobQuery.data;
  const isJobRunning = activeJob?.status === "running" || activeJob?.status === "queued";

  // While this tab is active and sending, gently nudge the worker to process faster than cron
  useEffect(() => {
    if (!isJobRunning) return;
    const timer = setInterval(() => {
      nudge().catch(() => {});
      queryClient.invalidateQueries({ queryKey: ["sender-job", ownerKey] });
    }, 2500);
    return () => clearInterval(timer);
  }, [isJobRunning, nudge, ownerKey, queryClient]);

  const importFile = async (file: File) => {
    if (file.size > MAX_IMPORT_BYTES) {
      toast.error("That file is too big. Please use a file under 10 MB.");
      return;
    }
    try {
      const found = emailsFromCsv(await file.text());
      if (found.length === 0) {
        toast.error("No email addresses were found in that file.");
        return;
      }
      const before = new Set(parseEmailList(recipientText).filter(isValidEmailSyntax));
      const fresh = found.filter((e) => !before.has(e));
      const accepted = fresh.slice(0, Math.max(0, SENDER_LIMIT - before.size));
      const added = accepted.length;
      setRecipientText((prev) => addToListText(prev, accepted));
      if (accepted.length < fresh.length) {
        toast.warning("The list has reached its 100,000-address limit; extra addresses weren't added.");
      }
      toast.success(
        added === 0
          ? "Every address in that file is already in the list."
          : `Added ${added.toLocaleString("en-US")} ${added === 1 ? "address" : "addresses"} from ${file.name}.`,
      );
    } catch {
      toast.error("That file couldn't be read. Please try another one.");
    }
  };

  useEffect(() => {
    const saved = readSmtp();
    if (saved) {
      setSmtp(saved);
      setRemember(true);
    }
    const draft = readDraft();
    if (draft) {
      setSubject(draft.subject);
      setHtml(draft.html);
      setText(draft.text ?? "");
      setRecipientText(draft.recipients);
      setEmailUrl(draft.emailUrl ?? "");
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (loaded) writeSmtp(remember ? smtp : null);
  }, [loaded, remember, smtp]);

  useEffect(() => {
    if (loaded) writeDraft({ subject, html, recipients: recipientText, emailUrl, text });
  }, [loaded, subject, html, recipientText, emailUrl, text]);

  const set = <K extends keyof SmtpSettings>(key: K, value: SmtpSettings[K]) =>
    setSmtp((prev) => ({ ...prev, [key]: value }));

  const recipients = useMemo(() => parseEmailList(recipientText).filter(isValidEmailSyntax), [recipientText]);
  const toSend = recipients.slice(0, SENDER_LIMIT);

  const ready = () => {
    const s = smtpSchema.safeParse(smtp);
    if (!s.success) {
      const path = String(s.error.issues[0]?.path[0] ?? "");
      const what: Record<string, string> = {
        host: "the mail server address",
        port: "the port",
        fromEmail: "a valid sender email",
        replyTo: "a valid reply-to email (or leave it empty)",
      };
      toast.error(`Please enter ${what[path] ?? "the mail server settings"}.`);
      return null;
    }
    const l = letterSchema.safeParse({ subject, html, emailUrl, text });
    if (!l.success) {
      const long = l.error.issues[0]?.path[0] === "emailUrl";
      toast.error(long ? "The [[-Email-URL-]] value is too long." : "Please write a subject and the letter.");
      return null;
    }
    return { smtp: s.data, letter: l.data };
  };

  const test = useMutation({
    mutationFn: async () => {
      const input = ready();
      if (!input) return;
      if (!isValidEmailSyntax(testTo.trim().toLowerCase())) {
        toast.error("Enter the address to send the test to.");
        return;
      }
      const res = await sendBatch({ data: { ...input, recipients: [testTo.trim().toLowerCase()], pauseMs: 0 } });
      const first = res.results[0];
      if (res.error) toast.error(res.error);
      else if (first?.ok) toast.success(`Test sent to ${first.email}. Check that inbox.`);
      else toast.error(first?.error ?? "The test didn't go out.");
    },
    onError: () => toast.error("The test didn't go out. Please try again."),
  });

  const startBackgroundSend = useMutation({
    mutationFn: async () => {
      const input = ready();
      if (!input) return;
      if (toSend.length === 0) {
        toast.error("Please add at least one recipient address.");
        return;
      }
      await startJob({
        data: {
          ownerKey,
          smtp: input.smtp,
          letter: input.letter,
          recipients: toSend,
          pauseMs: pause * 1000,
        },
      });
      await queryClient.invalidateQueries({ queryKey: ["sender-job", ownerKey] });
      toast.success("Background sending started! You can close this tab anytime.");
    },
    onError: () => toast.error("Could not start background send. Please try again."),
  });

  const stopAction = useMutation({
    mutationFn: async () => {
      if (!activeJob) return;
      await stopJob({ data: { ownerKey, jobId: activeJob.id } });
      await queryClient.invalidateQueries({ queryKey: ["sender-job", ownerKey] });
      toast.info("Sending stopped.");
    },
  });

  const clearAction = useMutation({
    mutationFn: async () => {
      if (!activeJob) return;
      await clearJob({ data: { ownerKey, jobId: activeJob.id } });
      await queryClient.invalidateQueries({ queryKey: ["sender-job", ownerKey] });
      toast.success("Sending report cleared.");
    },
  });

  const outcomes = (activeJob?.outcomes as Outcome[] | undefined) ?? [];
  const failed = outcomes.filter((o) => !o.ok);
  const sent = activeJob?.sent_count ?? 0;
  const total = activeJob?.total_recipients ?? 0;

  const busy = test.isPending || startBackgroundSend.isPending || isJobRunning;
  const previewValues = recipientValues(toSend[0] ?? "john@example.com", emailUrl.trim());
  const preview = html.trim()
    ? fillPlaceholders(html, previewValues, true)
    : `<pre style="white-space:pre-wrap;overflow-wrap:anywhere">${fillPlaceholders("{{letter}}", { letter: fillPlaceholders(text, previewValues, false) }, true)}</pre>`;

  return (
    <main className="mx-auto max-w-5xl px-4 py-10">
      <section className="max-w-3xl">
        <p className="font-mono text-xs font-semibold uppercase tracking-widest text-brand">Email sender</p>
        <h1 className="mt-2 font-display text-4xl leading-[1.05] font-extrabold tracking-tight sm:text-6xl">
          Write it once. Send it to your list.
        </h1>
        <p className="mt-4 text-lg text-muted-foreground">
          Design an HTML letter and send it through your own mail server. Runs in the background even if you close the site.
        </p>
      </section>

      {/* Background Status Alert Banner */}
      {isJobRunning && (
        <div className="mt-6 border-2 border-foreground bg-brand/10 p-4 shadow-hard">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-bold text-foreground">Sending emails in the background...</p>
              <p className="text-xs text-muted-foreground">
                Progress: {sent + failed.length} / {total} emails processed. You can safely close or leave this site.
              </p>
            </div>
            <Button size="sm" variant="outline" disabled={stopAction.isPending} onClick={() => stopAction.mutate()}>
              Stop sending
            </Button>
          </div>
        </div>
      )}

      <fieldset disabled={busy} className="contents">
        <section className="mt-8 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6" aria-labelledby="smtp-heading">
          <h2 id="smtp-heading" className="font-display text-xl font-bold">1. Mail server (SMTP)</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Your password is used on the server solely while sending and is automatically purged upon completion.
          </p>
          <div className="mt-4 grid gap-4 md:grid-cols-3">
            <Field id="smtp-host" label="SMTP server">
              <input id="smtp-host" className={field} value={smtp.host} placeholder="smtp.yourprovider.com" onChange={(e) => set("host", e.target.value.trim())} />
            </Field>
            <Field id="smtp-security" label="Security">
              <select
                id="smtp-security"
                className={field}
                value={smtp.security}
                onChange={(e) => {
                  const s = e.target.value as SmtpSettings["security"];
                  set("security", s);
                  if (smtp.port === 0 || smtp.port === PORT_FOR[smtp.security]) set("port", PORT_FOR[s]);
                }}
              >
                {(["ssl", "starttls", "none"] as const).map((s) => (
                  <option key={s} value={s}>{SECURITY_LABEL[s]}</option>
                ))}
              </select>
            </Field>
            <Field id="smtp-port" label="Port">
              <input
                id="smtp-port"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                className={field}
                value={smtp.port === 0 ? "" : smtp.port}
                placeholder={String(PORT_FOR[smtp.security])}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, "");
                  set("port", digits === "" ? 0 : Number(digits));
                }}
              />
            </Field>
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Field id="smtp-user" label="Username">
              <input id="smtp-user" className={field} value={smtp.username} placeholder="you@yourdomain.com" onChange={(e) => set("username", e.target.value.trim())} />
            </Field>
            <Field id="smtp-pass" label="Password or app password">
              <input id="smtp-pass" type="password" className={field} value={smtp.password} placeholder="••••••••" onChange={(e) => set("password", e.target.value)} />
            </Field>
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-3">
            <Field id="smtp-name" label="From name">
              <input id="smtp-name" className={field} value={smtp.fromName} placeholder="Jane Doe" onChange={(e) => set("fromName", e.target.value)} />
            </Field>
            <Field id="smtp-from" label="From email">
              <input id="smtp-from" className={field} value={smtp.fromEmail} placeholder="you@yourdomain.com" onChange={(e) => set("fromEmail", e.target.value.trim())} />
            </Field>
            <Field id="smtp-reply" label="Reply-to (optional)">
              <input id="smtp-reply" className={field} value={smtp.replyTo} placeholder="support@yourdomain.com" onChange={(e) => set("replyTo", e.target.value.trim())} />
            </Field>
          </div>
          <label className="mt-4 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="size-4 accent-brand" />
            Remember my mail server settings on this device
          </label>
        </section>

        {/* Letter composition */}
        <section className="mt-8 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6" aria-labelledby="letter-heading">
          <h2 id="letter-heading" className="font-display text-xl font-bold">2. The letter</h2>
          <div className="mt-4">
            <Field id="letter-subject" label="Subject">
              <input id="letter-subject" className={field} value={subject} placeholder="A quick hello from [[-Domain-]]" onChange={(e) => setSubject(e.target.value)} />
            </Field>
          </div>
          <div className="mt-4">
            <Field id="letter-url" label="Value for [[-Email-URL-]]">
              <input id="letter-url" className={field} value={emailUrl} placeholder="https://example.com/demo" onChange={(e) => setEmailUrl(e.target.value)} />
            </Field>
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <div>
              <label htmlFor="letter-html" className="font-mono text-xs font-semibold uppercase">HTML letter</label>
              <textarea id="letter-html" rows={12} className={`${field} h-auto font-mono text-xs`} value={html} onChange={(e) => setHtml(e.target.value)} />
            </div>
            <div>
              <p className="font-mono text-xs font-semibold uppercase">Preview</p>
              <div className="mt-1 h-72 overflow-auto border-2 border-foreground bg-background p-4" dangerouslySetInnerHTML={{ __html: preview }} />
            </div>
          </div>
          <div className="mt-4">
            <label htmlFor="letter-text" className="font-mono text-xs font-semibold uppercase">Plain text letter</label>
            <textarea id="letter-text" rows={6} className={`${field} h-auto font-mono text-xs`} value={text} placeholder="Plain text version..." onChange={(e) => setText(e.target.value)} />
          </div>
        </section>

        {/* Recipients */}
        <section className="mt-8 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6" aria-labelledby="recipients-heading">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 id="recipients-heading" className="font-display text-xl font-bold">3. Recipients</h2>
              <p className="mt-1 text-sm text-muted-foreground">{toSend.length.toLocaleString("en-US")} valid addresses ready</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  const verified = readVerifiedRecipients();
                  if (verified.length === 0) {
                    toast.error("No verified emails found yet. Run the verifier first.");
                    return;
                  }
                  setRecipientText((prev) => addToListText(prev, verified));
                  toast.success(`Added ${verified.length} verified addresses.`);
                }}
              >
                Add verified emails
              </Button>
              <input ref={fileRef} type="file" accept=".csv,.txt,text/csv,text/plain" className="sr-only" onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) importFile(f);
                e.target.value = "";
              }} />
              <Button type="button" size="sm" variant="outline" onClick={() => fileRef.current?.click()}>
                Import file (.csv, .txt)
              </Button>
            </div>
          </div>
          <div className="mt-4">
            <textarea
              id="recipients-list"
              rows={8}
              className={`${field} h-auto font-mono text-xs`}
              value={recipientText}
              placeholder="one@example.com&#10;two@example.com"
              onChange={(e) => setRecipientText(e.target.value)}
            />
          </div>
        </section>
      </fieldset>

      {/* Sending Actions */}
      <section className="mt-8 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6" aria-labelledby="send-heading">
        <h2 id="send-heading" className="font-display text-xl font-bold">4. Send</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="border border-border p-4">
            <h3 className="font-bold">Send a test</h3>
            <div className="mt-3 flex gap-2">
              <input className={field} value={testTo} placeholder="you@yourdomain.com" onChange={(e) => setTestTo(e.target.value.trim())} />
              <Button disabled={busy} onClick={() => test.mutate()}>Send test</Button>
            </div>
          </div>
          <div className="border border-border p-4">
            <h3 className="font-bold">Send to entire list</h3>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <label className="text-sm">
                Pause:
                <select className={`${field} ml-2 inline-block h-9 w-auto`} value={pause} onChange={(e) => setPause(Number(e.target.value) as any)}>
                  {PAUSE_CHOICES.map((p) => <option key={p} value={p}>{p}s</option>)}
                </select>
              </label>
              <Button disabled={busy || toSend.length === 0} onClick={() => startBackgroundSend.mutate()}>
                {isJobRunning ? "Sending..." : `Send to all (${toSend.length})`}
              </Button>
            </div>
          </div>
        </div>
      </section>

      {/* Report Display */}
      {activeJob && (
        <section className="mt-8 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-xl font-bold">Sending report</h2>
            {!isJobRunning && (
              <Button size="sm" variant="ghost" onClick={() => clearAction.mutate()}>Dismiss report</Button>
            )}
          </div>
          <dl className="mt-4 grid grid-cols-3 gap-3">
            <Count label="Total" value={total} />
            <Count label="Sent" value={sent} />
            <Count label="Failed" value={failed.length} />
          </dl>
          {outcomes.length > 0 && (
            <div className="mt-4 flex gap-2">
              <Button size="sm" variant="outline" onClick={() => downloadText("sending-report.csv", toCsv(outcomes))}>
                Download CSV report
              </Button>
            </div>
          )}
        </section>
      )}
    </main>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="font-mono text-xs font-semibold uppercase">{label}</label>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div className="border-2 border-foreground bg-card p-3">
      <dt className="font-mono text-[11px] uppercase text-muted-foreground">{label}</dt>
      <dd className="font-display text-3xl font-bold">{value}</dd>
    </div>
  );
}
