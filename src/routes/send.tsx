import { useEffect, useId, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { downloadText } from "@/lib/download";
import { emailsFromCsv, isValidEmailSyntax, parseEmailList, toCsv } from "@/lib/emails";
import { useOwnerKey } from "@/hooks/use-owner-key";
import {
  BATCH_COOLDOWN_CHOICES,
  DEFAULT_BATCH_COOLDOWN_SECONDS,
  EMPTY_SMTP,
  fillPlaceholders,
  letterSchema,
  PAUSE_CHOICES,
  PORT_FOR,
  recipientValues,
  SENDER_LIMIT,
  smtpSchema,
  type Letter,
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
import {
  readDraft,
  readSmtp,
  readVerifiedRecipients,
  writeDraft,
  writeSmtp,
} from "@/lib/sender-settings";

export const Route = createFileRoute("/send")({
  component: SendPage,
  head: () => ({
    meta: [
      { title: "Sender · Email Shop" },
      {
        name: "description",
        content: "Send HTML or plain-text letters with your own SMTP server.",
      },
    ],
  }),
});

const MAX_IMPORT_BYTES = 10 * 1024 * 1024; // 10 MB

function SendPage() {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const ownerKey = useOwnerKey();

  const [smtp, setSmtp] = useState<SmtpSettings>(() => readSmtp() ?? EMPTY_SMTP);
  const [portInput, setPortInput] = useState<string>(() => String(smtp.port || 587));

  const savedDraft = readDraft();
  const [letter, setLetter] = useState<Letter>(() => ({
    subject: savedDraft?.subject ?? "",
    html: savedDraft?.html ?? "",
    text: savedDraft?.text ?? "",
    emailUrl: savedDraft?.emailUrl ?? "",
  }));
  const [recipientsText, setRecipientsText] = useState<string>(() => savedDraft?.recipients ?? "");

  // Avoid an unnecessary per-recipient delay; batch pacing remains enforced server-side.
  const [pauseSeconds, setPauseSeconds] = useState<(typeof PAUSE_CHOICES)[number]>(0);

  // Default cooldown between 1,000-email batches: 1 minute (60 seconds)
  const [batchCooldownSeconds, setBatchCooldownSeconds] = useState<number>(
    DEFAULT_BATCH_COOLDOWN_SECONDS,
  );

  const [testRecipient, setTestRecipient] = useState("");
  const [showPreview, setShowPreview] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);

  // Countdown timer clock
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Server functions
  const sendBatch = useServerFn(sendLetterBatch);
  const startJob = useServerFn(startSenderJob);
  const stopJob = useServerFn(stopSenderJob);
  const clearJob = useServerFn(clearSenderJob);
  const nudge = useServerFn(nudgeSenderProcessor);
  const getActiveJob = useServerFn(getActiveSenderJob);

  // Poll background job
  const { data: activeJob } = useQuery({
    queryKey: ["sender-job", ownerKey],
    queryFn: () => (ownerKey ? getActiveJob({ data: { ownerKey } }) : null),
    enabled: Boolean(ownerKey),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "queued" || status === "running" ? 1000 : false;
    },
  });

  const isBackgroundBusy = activeJob?.status === "queued" || activeJob?.status === "running";
  const isBusy = sendingTest || isBackgroundBusy;

  // Background processor nudger (runs sequentially)
  useEffect(() => {
    const jobId = activeJob?.id ?? "";
    if (!isBackgroundBusy || !ownerKey || !jobId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;

    async function tick() {
      try {
        await nudge({ data: { jobId } });
        if (!cancelled && ownerKey) {
          queryClient.invalidateQueries({ queryKey: ["sender-job", ownerKey] });
        }
      } catch {
        // Network or server retry on next tick
      }
      if (!cancelled) {
        timer = setTimeout(tick, 1000);
      }
    }

    timer = setTimeout(tick, 1000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isBackgroundBusy, activeJob?.id, ownerKey, nudge, queryClient]);

  // Persist settings and draft to local storage
  useEffect(() => {
    writeSmtp(smtp);
  }, [smtp]);

  useEffect(() => {
    writeDraft({
      subject: letter.subject,
      html: letter.html,
      text: letter.text,
      emailUrl: letter.emailUrl,
      recipients: recipientsText,
    });
  }, [letter, recipientsText]);

  const recipients = parseEmailList(recipientsText);

  const startMutation = useMutation({
    mutationFn: async () => {
      if (!ownerKey) throw new Error("Loading session key, please try again in a moment.");
      const validSmtp = smtpSchema.parse(smtp);
      const validLetter = letterSchema.parse(letter);
      if (recipients.length === 0) throw new Error("Add at least one recipient.");
      return startJob({
        data: {
          ownerKey,
          smtp: validSmtp,
          letter: validLetter,
          recipients: recipients.slice(0, SENDER_LIMIT),
          pauseMs: Math.round(pauseSeconds * 1000),
          batchCooldownSeconds,
        },
      });
    },
    onSuccess: () => {
      toast.success("Sending started. You can leave this page while the background worker runs.");
      if (ownerKey) queryClient.invalidateQueries({ queryKey: ["sender-job", ownerKey] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Couldn't start sending.");
    },
  });

  const stopMutation = useMutation({
    mutationFn: async () => {
      if (!ownerKey || !activeJob?.id) return;
      return stopJob({ data: { ownerKey, jobId: activeJob.id } });
    },
    onSuccess: () => {
      toast.info("Sending stopped.");
      if (ownerKey) queryClient.invalidateQueries({ queryKey: ["sender-job", ownerKey] });
    },
  });

  const clearMutation = useMutation({
    mutationFn: async () => {
      if (!ownerKey || !activeJob?.id) return;
      return clearJob({ data: { ownerKey, jobId: activeJob.id } });
    },
    onSuccess: () => {
      if (ownerKey) queryClient.invalidateQueries({ queryKey: ["sender-job", ownerKey] });
    },
  });

  async function handleTestSend() {
    if (!isValidEmailSyntax(testRecipient)) {
      toast.error("Enter a valid test recipient email.");
      return;
    }
    const parsedSmtp = smtpSchema.safeParse(smtp);
    if (!parsedSmtp.success) {
      toast.error(parsedSmtp.error.issues[0]?.message ?? "Check SMTP settings.");
      return;
    }
    const parsedLetter = letterSchema.safeParse(letter);
    if (!parsedLetter.success) {
      toast.error(parsedLetter.error.issues[0]?.message ?? "Write a subject and letter.");
      return;
    }

    setSendingTest(true);
    try {
      const res = await sendBatch({
        data: {
          smtp: parsedSmtp.data,
          letter: parsedLetter.data,
          recipients: [testRecipient.trim()],
          pauseMs: 0,
        },
      });
      if (res.error) {
        toast.error(res.error);
      } else if (res.results[0]?.ok) {
        toast.success(`Test email sent to ${testRecipient}`);
      } else {
        toast.error(res.results[0]?.error || "Test send failed.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't send test email.");
    } finally {
      setSendingTest(false);
    }
  }

  async function importFile(file: File) {
    if (file.size > MAX_IMPORT_BYTES) {
      toast.error("File is larger than 10 MB.");
      return;
    }
    try {
      const text = await file.text();
      const imported = emailsFromCsv(text);
      if (imported.length === 0) {
        toast.error("No valid email addresses found in file.");
        return;
      }
      const existing = new Set(recipients);
      const newEmails = imported.filter((e) => !existing.has(e));
      const spaceLeft = Math.max(0, SENDER_LIMIT - existing.size);
      const toAdd = newEmails.slice(0, spaceLeft);

      if (toAdd.length === 0) {
        toast.info("All emails in file are already in your recipients list or limit reached.");
        return;
      }

      const updated = recipientsText.trim()
        ? `${recipientsText.trim()}\n${toAdd.join("\n")}`
        : toAdd.join("\n");
      setRecipientsText(updated);

      if (newEmails.length > spaceLeft) {
        toast.warning(
          `Added ${toAdd.length} emails. Reached maximum capacity of ${SENDER_LIMIT.toLocaleString()}.`,
        );
      } else {
        toast.success(`Imported ${toAdd.length} email addresses.`);
      }
    } catch {
      toast.error("Failed to read file.");
    }
  }

  function addVerifiedEmails() {
    const verified = readVerifiedRecipients();
    if (verified.length === 0) {
      toast.info("No valid emails found in the Verifier yet.");
      return;
    }
    const existing = new Set(recipients);
    const newEmails = verified.filter((e) => !existing.has(e));
    const spaceLeft = Math.max(0, SENDER_LIMIT - existing.size);
    const toAdd = newEmails.slice(0, spaceLeft);

    if (toAdd.length === 0) {
      toast.info("All verified emails are already in the list.");
      return;
    }

    const updated = recipientsText.trim()
      ? `${recipientsText.trim()}\n${toAdd.join("\n")}`
      : toAdd.join("\n");
    setRecipientsText(updated);
    toast.success(`Added ${toAdd.length} verified emails.`);
  }

  const previewValues = recipientValues(
    recipients[0] || testRecipient || "sample@example.com",
    letter.emailUrl,
  );
  const previewSubject = fillPlaceholders(letter.subject || "(No subject)", previewValues, false);
  const previewHtml = fillPlaceholders(
    letter.html || "<p><i>(No HTML letter written)</i></p>",
    previewValues,
    true,
  );
  const previewText = fillPlaceholders(
    letter.text || "(Plain text will be automatically generated from HTML)",
    previewValues,
    false,
  );

  const outcomes =
    (activeJob?.outcomes as { email: string; ok: boolean; error?: string }[] | null) ?? [];
  const sent = activeJob?.sent_count ?? 0;
  const failed = outcomes.filter((o) => !o.ok);
  const totalRecipients = activeJob?.total_recipients ?? 0;
  const totalProcessed = sent + failed.length;
  const progressPercent =
    totalRecipients > 0 ? Math.min(100, Math.round((totalProcessed / totalRecipients) * 100)) : 0;

  // Compute cooldown countdown state
  const jobCooldownSec =
    (activeJob as { batch_cooldown_seconds?: number } | null)?.batch_cooldown_seconds ??
    DEFAULT_BATCH_COOLDOWN_SECONDS;
  const nextIdx = (activeJob as { next_index?: number } | null)?.next_index ?? 0;
  const isBetweenBatches =
    isBackgroundBusy && nextIdx > 0 && nextIdx < totalRecipients && jobCooldownSec > 0;

  const elapsedSinceUpdateSec = activeJob?.updated_at
    ? Math.floor((now - new Date(activeJob.updated_at).getTime()) / 1000)
    : 0;
  const cooldownRemainingSec = Math.max(0, jobCooldownSec - elapsedSinceUpdateSec);
  const isCurrentlyWaitingCooldown = isBetweenBatches && cooldownRemainingSec > 0;

  const cooldownMins = Math.floor(cooldownRemainingSec / 60);
  const cooldownSecs = cooldownRemainingSec % 60;
  const cooldownTimerText = `${cooldownMins}m ${cooldownSecs.toString().padStart(2, "0")}s`;

  // Accurate status title
  const statusTitle = isCurrentlyWaitingCooldown
    ? `Batch of 1,000 finished · Next batch in ${cooldownTimerText}`
    : activeJob?.status === "running"
      ? "Sending..."
      : activeJob?.status === "queued"
        ? "Queued..."
        : activeJob?.status === "finished"
          ? failed.length > 0
            ? "Sending finished with some failed emails"
            : totalProcessed < totalRecipients
              ? "Partially sent (stopped early)"
              : "Sending complete"
          : `Stopped (${activeJob?.status})`;

  return (
    <main className="mx-auto max-w-4xl px-4 py-8">
      <header className="mb-8">
        <h1 className="text-3xl font-bold tracking-tight">Email Sender</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Send HTML or plain-text letters using your own SMTP server.
        </p>
      </header>

      {/* Background job progress banner */}
      {activeJob && (
        <section className="mb-6 rounded-lg border bg-card p-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <span
                  className={`inline-block h-2.5 w-2.5 rounded-full ${
                    isCurrentlyWaitingCooldown
                      ? "bg-amber-500 animate-pulse"
                      : activeJob.status === "running" || activeJob.status === "queued"
                        ? "bg-primary animate-pulse"
                        : activeJob.status === "finished"
                          ? failed.length > 0
                            ? "bg-amber-500"
                            : "bg-green-600"
                          : "bg-destructive"
                  }`}
                />
                <h2 className="text-base font-semibold">{statusTitle}</h2>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {isCurrentlyWaitingCooldown
                  ? `Pausing ${Math.round(jobCooldownSec / 60)} minutes between 1,000-recipient groups to stay within the configured 10,000 ceiling. Keep this page open while sending continues.`
                  : isBackgroundBusy
                    ? "Sending on the server in batches of 1,000. Keep this tab open while sending continues."
                    : `Finished at ${new Date(activeJob.updated_at).toLocaleTimeString()}`}
              </p>
            </div>

            <div className="flex items-center gap-2">
              {isBackgroundBusy ? (
                <Button
                  size="sm"
                  variant="destructive"
                  onClick={() => stopMutation.mutate()}
                  disabled={stopMutation.isPending}
                >
                  Stop sending
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => clearMutation.mutate()}
                  disabled={clearMutation.isPending}
                >
                  Clear report
                </Button>
              )}
            </div>
          </div>

          <div className="mt-4">
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>
                {totalProcessed} / {totalRecipients} emails processed
              </span>
              <span>{progressPercent}%</span>
            </div>
            <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-secondary">
              <div
                className="h-full bg-primary transition-all duration-300"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          </div>

          <dl className="mt-4 grid grid-cols-3 gap-4 border-t pt-3 text-center sm:text-left">
            <Count label="Total" value={totalRecipients} />
            <Count label="Sent" value={sent} />
            <Count label="Failed" value={failed.length} />
          </dl>

          {outcomes.length > 0 && (
            <div className="mt-4 flex gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  downloadText(
                    "sending-report.csv",
                    toCsv([
                      ["Email", "Status", "Error"],
                      ...outcomes.map((o) => [o.email, o.ok ? "Sent" : "Failed", o.error ?? ""]),
                    ]),
                  )
                }
              >
                Download CSV report
              </Button>
            </div>
          )}
        </section>
      )}

      {/* SMTP configuration */}
      <section className="mb-6 rounded-lg border bg-card p-5 shadow-sm">
        <h2 className="text-lg font-semibold">SMTP Connection</h2>
        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-3">
          <div>
            <Label text="Host" />
            <Input
              value={smtp.host}
              disabled={isBusy}
              placeholder="smtp.example.com"
              onChange={(e) => setSmtp({ ...smtp, host: e.target.value })}
            />
          </div>
          <div>
            <Label text="Port" />
            <Input
              type="number"
              value={portInput}
              disabled={isBusy}
              onChange={(e) => {
                const val = e.target.value;
                setPortInput(val);
                const num = parseInt(val, 10);
                if (!isNaN(num) && num > 0 && num <= 65535) {
                  setSmtp({ ...smtp, port: num });
                }
              }}
            />
          </div>
          <div>
            <Label text="Security" />
            <select
              className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs"
              value={smtp.security}
              disabled={isBusy}
              onChange={(e) => {
                const security = e.target.value as SmtpSettings["security"];
                const defaultPort = PORT_FOR[security];
                setSmtp({ ...smtp, security, port: defaultPort });
                setPortInput(String(defaultPort));
              }}
            >
              <option value="starttls">STARTTLS (Port 587)</option>
              <option value="ssl">SSL / TLS (Port 465)</option>
              <option value="none">None (Port 2525 / 25)</option>
            </select>
          </div>
          <div>
            <Label text="Username" />
            <Input
              value={smtp.username}
              disabled={isBusy}
              placeholder="user@example.com"
              onChange={(e) => setSmtp({ ...smtp, username: e.target.value })}
            />
          </div>
          <div>
            <Label text="Password" />
            <Input
              type="password"
              value={smtp.password}
              disabled={isBusy}
              placeholder="••••••••"
              onChange={(e) => setSmtp({ ...smtp, password: e.target.value })}
            />
          </div>
          <div>
            <Label text="From Name" />
            <Input
              value={smtp.fromName}
              disabled={isBusy}
              placeholder="Company Name"
              onChange={(e) => setSmtp({ ...smtp, fromName: e.target.value })}
            />
          </div>
          <div>
            <Label text="From Email" />
            <Input
              type="email"
              value={smtp.fromEmail}
              disabled={isBusy}
              placeholder="info@example.com"
              onChange={(e) => setSmtp({ ...smtp, fromEmail: e.target.value })}
            />
          </div>
          <div>
            <Label text="Reply-To (Optional)" />
            <Input
              type="email"
              value={smtp.replyTo}
              disabled={isBusy}
              placeholder="replies@example.com"
              onChange={(e) => setSmtp({ ...smtp, replyTo: e.target.value })}
            />
          </div>
        </div>
      </section>

      {/* Letter details */}
      <section className="mb-6 rounded-lg border bg-card p-5 shadow-sm">
        <h2 className="text-lg font-semibold">Letter</h2>
        <div className="mt-4 space-y-4">
          <div>
            <Label text="Subject" />
            <Input
              value={letter.subject}
              disabled={isBusy}
              placeholder="e.g. Special offer for [[-Domain-]]"
              onChange={(e) => setLetter({ ...letter, subject: e.target.value })}
            />
          </div>
          <div>
            <Label text="Value for [[-Email-URL-]]" />
            <Input
              value={letter.emailUrl}
              disabled={isBusy}
              placeholder="e.g. https://yourdomain.com/landing?u=[[-Email-]]"
              onChange={(e) => setLetter({ ...letter, emailUrl: e.target.value })}
            />
          </div>
          <div>
            <Label text="HTML Letter" />
            <textarea
              className="flex min-h-[140px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              value={letter.html}
              disabled={isBusy}
              placeholder="<p>Hello [[-Email-]],</p><p>We noticed your website at [[-Domain-]]...</p>"
              onChange={(e) => setLetter({ ...letter, html: e.target.value })}
            />
          </div>
          <div>
            <Label text="Plain text letter (optional fallback)" />
            <textarea
              className="flex min-h-[90px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
              value={letter.text}
              disabled={isBusy}
              placeholder="Leave empty to auto-generate from the HTML above."
              onChange={(e) => setLetter({ ...letter, text: e.target.value })}
            />
          </div>

          <div className="flex items-center justify-between pt-2">
            <Button size="sm" variant="outline" onClick={() => setShowPreview(!showPreview)}>
              {showPreview ? "Hide preview" : "Show preview"}
            </Button>
          </div>

          {showPreview && (
            <div className="rounded-md border bg-muted/30 p-4">
              <h3 className="text-xs font-semibold uppercase text-muted-foreground">Preview</h3>
              <p className="mt-2 text-sm font-medium">Subject: {previewSubject}</p>
              <div
                className="mt-3 rounded border bg-background p-4 text-sm"
                dangerouslySetInnerHTML={{ __html: previewHtml }}
              />
              <div className="mt-3">
                <span className="text-xs font-semibold text-muted-foreground">
                  Plain-text version:
                </span>
                <pre className="mt-1 whitespace-pre-wrap rounded border bg-background p-3 text-xs text-muted-foreground">
                  {previewText}
                </pre>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Recipients and pacing controls */}
      <section className="mb-6 rounded-lg border bg-card p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">
            Recipients ({recipients.length.toLocaleString()})
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.txt,text/csv,text/plain"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) importFile(f);
                e.target.value = "";
              }}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={() => fileInputRef.current?.click()}
            >
              Import file (.csv, .txt)
            </Button>
            <Button size="sm" variant="outline" disabled={isBusy} onClick={addVerifiedEmails}>
              Add verified emails
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={isBusy || !recipientsText}
              onClick={() => setRecipientsText("")}
            >
              Clear
            </Button>
          </div>
        </div>

        <div className="mt-4">
          <textarea
            className="flex min-h-[120px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
            value={recipientsText}
            disabled={isBusy}
            placeholder="One email per line, or comma-separated..."
            onChange={(e) => setRecipientsText(e.target.value)}
          />
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-6 border-t pt-4">
          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground">Pause between emails:</span>
            <select
              className="h-8 rounded-md border border-input bg-transparent px-2 text-sm"
              value={pauseSeconds}
              disabled={isBusy}
              onChange={(e) =>
                setPauseSeconds(Number(e.target.value) as (typeof PAUSE_CHOICES)[number])
              }
            >
              {PAUSE_CHOICES.map((s) => (
                <option key={s} value={s}>
                  {s}s
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-sm text-muted-foreground">Pause between 1,000-email batches:</span>
            <select
              className="h-8 rounded-md border border-input bg-transparent px-2 text-sm"
              value={batchCooldownSeconds}
              disabled={isBusy}
              onChange={(e) => setBatchCooldownSeconds(Number(e.target.value))}
            >
              {BATCH_COOLDOWN_CHOICES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* Action controls */}
      <section className="rounded-lg border bg-card p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-4">
          {/* Test send */}
          <div className="flex flex-1 items-center gap-2">
            <Input
              type="email"
              value={testRecipient}
              disabled={isBusy}
              placeholder="test-recipient@example.com"
              onChange={(e) => setTestRecipient(e.target.value)}
            />
            <Button
              variant="secondary"
              disabled={isBusy || !testRecipient}
              onClick={handleTestSend}
            >
              {sendingTest ? "Sending..." : "Send test"}
            </Button>
          </div>

          {/* Full send */}
          <Button
            size="lg"
            disabled={isBusy || recipients.length === 0}
            onClick={() => startMutation.mutate()}
          >
            {isBackgroundBusy
              ? "Sending..."
              : `Send to ${recipients.length.toLocaleString()} recipients`}
          </Button>
        </div>
      </section>
    </main>
  );
}

function Label({ text }: { text: string }) {
  const id = useId();
  return (
    <label htmlFor={id} className="mb-1 block text-xs font-medium text-muted-foreground">
      {text}
    </label>
  );
}

function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 ${props.className ?? ""}`}
    />
  );
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-xl font-semibold">{value.toLocaleString()}</dd>
    </div>
  );
}
