import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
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
import { sendLetterBatch } from "@/lib/sender.functions";
import { readDraft, readSmtp, readVerifiedRecipients, writeDraft, writeSmtp } from "@/lib/sender-settings";
import { addToListText } from "@/lib/verifier-list";
import { runSenderQueue } from "@/lib/sender-queue";

const TITLE = "Email sender — Email Shop";
const DESCRIPTION =
  "Send an HTML letter to your list through your own mail server (SMTP). Test it first, track every send. No sign-up.";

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
  const sendBatch = useServerFn(sendLetterBatch);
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
  const [outcomes, setOutcomes] = useState<Outcome[]>([]);
  const [total, setTotal] = useState(0);
  const stopRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);

  /** Reads a CSV or TXT file the visitor picked and adds its addresses to the recipients. */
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
      if (accepted.length < fresh.length) toast.warning("The list has reached its 100,000-address limit; extra addresses weren't added.");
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
    return () => { stopRef.current = true; };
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

  /** Checks the settings and letter, telling the visitor what's missing. */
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

  const sendAll = useMutation({
    mutationFn: async () => {
      const input = ready();
      if (!input) return;
      stopRef.current = false;
      setOutcomes([]);
      setTotal(toSend.length);
      let failures = 0;
      const status = await runSenderQueue({
        recipients: toSend,
        pauseMs: pause * 1000,
        stopped: () => stopRef.current,
        send: (batch) => sendBatch({ data: { ...input, recipients: batch, pauseMs: pause * 1000 } }),
        record: (results) => {
          failures += results.filter((r) => !r.ok).length;
          setOutcomes((prev) => [...prev, ...results]);
        },
      });
      if (status === "stopped") toast.info("Sending stopped.");
      else if (status === "failed" || failures > 0) toast.error("Some emails weren't sent. Check the sending report.");
      else toast.success("All done.");
    },
    onError: () => toast.error("Sending interrupted. Delivery of the last group couldn't be confirmed; check your mail server before retrying."),
  });

  const failed = useMemo(() => outcomes.filter((o) => !o.ok), [outcomes]);
  const sent = outcomes.length - failed.length;
  const busy = test.isPending || sendAll.isPending;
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
          Design an HTML letter and send it through your own mail server. Send yourself a test first.
        </p>
      </section>

      <fieldset disabled={busy} className="contents">
      <section className="mt-8 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6" aria-labelledby="smtp-heading">
        <h2 id="smtp-heading" className="font-display text-xl font-bold">
          1. Mail server (SMTP)
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Find these in your email provider's settings. Your password is only used to sign in to your mail
          server while sending; it is saved on this device only if you choose to remember these settings.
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
                const security = e.target.value as SmtpSettings["security"];
                setSmtp((prev) => ({ ...prev, security, port: PORT_FOR[security] }));
              }}
            >
              {(Object.keys(SECURITY_LABEL) as SmtpSettings["security"][]).map((k) => (
                <option key={k} value={k}>
                  {SECURITY_LABEL[k]}
                </option>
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
              placeholder="587"
              onChange={(e) => {
                const digits = e.target.value.replace(/\D/g, "");
                set("port", digits === "" ? 0 : Number(digits));
              }}
            />
          </Field>
          <Field id="smtp-user" label="Username">
            <input id="smtp-user" autoComplete="off" className={field} value={smtp.username} placeholder="Usually your email address" onChange={(e) => set("username", e.target.value)} />
          </Field>
          <Field id="smtp-pass" label="Password">
            <input id="smtp-pass" type="password" autoComplete="new-password" className={field} value={smtp.password} placeholder="Password or app password" onChange={(e) => set("password", e.target.value)} />
          </Field>
          <Field id="from-name" label="Sender name">
            <input id="from-name" className={field} value={smtp.fromName} placeholder="Bidex Global" onChange={(e) => set("fromName", e.target.value)} />
          </Field>
          <Field id="from-email" label="Sender email">
            <input id="from-email" type="email" className={field} value={smtp.fromEmail} placeholder="hello@yourcompany.com" onChange={(e) => set("fromEmail", e.target.value.trim())} />
          </Field>
          <Field id="reply-to" label="Reply-to (optional)">
            <input id="reply-to" type="email" className={field} value={smtp.replyTo} placeholder="sales@yourcompany.com" onChange={(e) => set("replyTo", e.target.value.trim())} />
          </Field>
        </div>
        <label className="mt-4 flex min-h-9 cursor-pointer items-center gap-2 text-sm font-semibold">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="size-5 shrink-0 accent-foreground" />
          Remember these settings on this device
        </label>
      </section>

      <section className="mt-6 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6" aria-labelledby="letter-heading">
        <h2 id="letter-heading" className="font-display text-xl font-bold">
          2. Letter
        </h2>
        <Field id="subject" label="Subject" className="mt-4">
          <input id="subject" className={field} maxLength={300} value={subject} placeholder="A note for [[-Domain-]]" onChange={(e) => setSubject(e.target.value)} />
        </Field>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <Field id="html" label="HTML letter">
            <textarea
              id="html"
              rows={16}
              spellCheck={false}
              value={html}
              onChange={(e) => setHtml(e.target.value)}
              className="w-full border-2 border-foreground bg-card p-3 font-mono text-xs outline-hidden focus-visible:ring-3 focus-visible:ring-ring"
            />
          </Field>
          <div>
            <p className="mb-1.5 text-sm font-semibold">Preview</p>
            <iframe
              title="Letter preview"
              sandbox=""
              srcDoc={preview}
              className="min-h-80 w-full border-2 border-foreground bg-card"
            />
          </div>
        </div>
        <Field id="plain-text" label="Plain text letter" className="mt-4">
          <textarea
            id="plain-text"
            rows={8}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={"Dear [[-Email-]],\n\nWrite your plain text letter here."}
            className="w-full border-2 border-foreground bg-card p-3 font-mono text-sm outline-hidden placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring"
          />
        </Field>
        <p className="mt-2 text-xs text-muted-foreground">
          Sent as the plain-text version of the email. Leave the HTML letter empty to send plain text only;
          leave this empty and a plain-text copy is made from the HTML letter.
        </p>
        <Field id="email-url" label="Value for [[-Email-URL-]]" className="mt-4">
          <input
            id="email-url"
            className={field}
            maxLength={2000}
            value={emailUrl}
            onChange={(e) => setEmailUrl(e.target.value)}
          />
        </Field>
      </section>
      </fieldset>

      <section className="mt-6 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6" aria-labelledby="recipients-heading">
        <h2 id="recipients-heading" className="font-display text-xl font-bold">
          3. Recipients
        </h2>
        <Field id="recipients" label="Send to" className="mt-4">
          <textarea
            id="recipients"
            disabled={busy}
            rows={6}
            value={recipientText}
            onChange={(e) => setRecipientText(e.target.value)}
            placeholder={"one@company.com\ntwo@another.org"}
            className="w-full border-2 border-foreground bg-card p-3 font-mono text-sm outline-hidden placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring"
          />
        </Field>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            {recipients.length > SENDER_LIMIT
              ? `${recipients.length} addresses — only the first ${SENDER_LIMIT.toLocaleString("en-US")} will be sent.`
              : `${recipients.length} ${recipients.length === 1 ? "address" : "addresses"} ready.`}
          </p>
          <div className="flex flex-wrap gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.txt,text/csv,text/plain"
              aria-label="File to import (.csv, .txt)"
              className="sr-only"
              tabIndex={-1}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void importFile(file);
              }}
            />
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}>
              Import file (.csv, .txt)
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                const list = readVerifiedRecipients();
                if (list.length === 0) toast.error("Verify emails first to add valid addresses here.");
                else setRecipientText((prev) => addToListText(prev, list));
              }}
            >
              Add verified emails
            </Button>
            {recipientText && (
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setRecipientText("")}>
                Clear
              </Button>
            )}
          </div>
        </div>

        <fieldset className="mt-5">
          <legend className="mb-1.5 text-sm font-semibold">Pause between emails (seconds)</legend>
          <div className="flex gap-2">
            {PAUSE_CHOICES.map((n) => (
              <Button
                key={n}
                type="button"
                variant="outline"
                disabled={busy}
                aria-pressed={pause === n}
                onClick={() => setPause(n)}
                className={`h-9 min-w-12 border-2 border-foreground px-2 font-mono text-sm font-semibold ${
                  pause === n ? "bg-foreground text-background" : "bg-card hover:bg-secondary"
                }`}
              >
                {n}
              </Button>
            ))}
          </div>
        </fieldset>

        <div className="mt-6 grid gap-4 border-t border-border pt-5 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
          <div className="flex flex-wrap items-end gap-2">
            <Field id="test-to" label="Send a test to" className="min-w-0 grow">
              <input id="test-to" disabled={busy} type="email" className={field} value={testTo} placeholder="you@yourcompany.com" onChange={(e) => setTestTo(e.target.value)} />
            </Field>
            <Button type="button" size="lg" variant="outline" disabled={busy} onClick={() => test.mutate()}>
              {test.isPending ? "Sending test…" : "Send test"}
            </Button>
          </div>
          {sendAll.isPending ? (
            <Button type="button" size="lg" variant="outline" onClick={() => (stopRef.current = true)}>
              Stop ({outcomes.length} / {total})
            </Button>
          ) : (
            <Button
              type="button"
              size="lg"
              disabled={busy || toSend.length === 0}
              onClick={() => sendAll.mutate()}
              className="border-2 border-foreground bg-brand text-brand-foreground shadow-hard-sm hover:bg-brand/90"
            >
              Send to {toSend.length.toLocaleString("en-US")} {toSend.length === 1 ? "recipient" : "recipients"}
            </Button>
          )}
        </div>
      </section>

      {outcomes.length > 0 && (
        <section className="mt-10" aria-labelledby="report-heading">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h2 id="report-heading" className="font-display text-2xl font-bold">
              Sending report
            </h2>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                downloadText(
                  "email-shop-send-report.csv",
                  toCsv([["Email", "Result", "Why"], ...outcomes.map((o) => [o.email, o.ok ? "Sent" : "Failed", o.error ?? ""])]),
                )
              }
            >
              Download report
            </Button>
          </div>
          <dl className="mt-4 grid grid-cols-3 gap-3">
            <Count label="Sent" value={sent} />
            <Count label="Failed" value={failed.length} />
            <Count label="Left" value={Math.max(0, total - outcomes.length)} />
          </dl>
          {failed.length > 0 && (
            <div className="mt-5 overflow-x-auto border-2 border-foreground bg-card shadow-hard">
              <table className="w-full text-left text-sm">
                <thead className="bg-secondary font-mono text-xs uppercase">
                  <tr>
                    <th className="px-4 py-2">Not sent</th>
                    <th className="px-4 py-2">Why</th>
                  </tr>
                </thead>
                <tbody>
                  {failed.slice(0, 500).map((o) => (
                    <tr key={o.email} className="border-t border-border">
                      <td className="px-4 py-2 font-mono text-[13px] break-all">{o.email}</td>
                      <td className="px-4 py-2 text-muted-foreground">{o.error}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </main>
  );
}

function Field({ id, label, className, children }: { id: string; label: string; className?: string; children: React.ReactNode }) {
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1.5 block text-sm font-semibold">
        {label}
      </label>
      {children}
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
