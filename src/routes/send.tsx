import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { downloadText } from "@/lib/download";
import { isBlockedProvider, parseEmailList, toCsv } from "@/lib/emails";
import { useOwnerKey } from "@/hooks/use-owner-key";
import {
  BATCH_COOLDOWN_CHOICES,
  DEFAULT_BATCH_COOLDOWN_SECONDS,
  EMPTY_SMTP,
  PAUSE_CHOICES,
  PORT_FOR,
  SEND_BATCH,
  SENDER_LIMIT,
  fillPlaceholders,
  recipientValues,
  type Letter,
  type SmtpSettings,
} from "@/lib/mail";
import {
  readDraft,
  readSmtp,
  readVerifiedRecipients,
  writeDraft,
  writeSmtp,
} from "@/lib/sender-settings";
import {
  clearSenderJob,
  getActiveSenderJob,
  nudgeSenderProcessor,
  sendLetterBatch,
  startSenderJob,
  stopSenderJob,
} from "@/lib/sender.functions";

type Outcome = { email: string; ok: boolean; error?: string };

export const Route = createFileRoute("/send")({
  component: SendPage,
  head: () => ({
    meta: [
      { title: "Sender · Email Shop" },
      {
        name: "description",
        content: "Send personalized HTML or plain-text letters using your own SMTP server.",
      },
    ],
  }),
});

function formatCooldownLabel(seconds: number): string {
  if (seconds < 60) return `${seconds} seconds`;
  const mins = Math.round(seconds / 60);
  return mins === 1 ? "1 minute" : `${mins} minutes`;
}

function SendPage() {
  const queryClient = useQueryClient();
  const ownerKey = useOwnerKey();

  // Settings & drafts kept in browser storage
  const [smtp, setSmtp] = useState<SmtpSettings>(() => readSmtp() ?? EMPTY_SMTP);
  const savedDraft = readDraft();
  const [letter, setLetter] = useState<Letter>(() => ({
    subject: savedDraft?.subject ?? "",
    html: savedDraft?.html ?? "",
    text: savedDraft?.text ?? "",
    emailUrl: savedDraft?.emailUrl ?? "",
  }));
  const [portInput, setPortInput] = useState<string>(() => String(smtp.port));
  const [rawRecipients, setRawRecipients] = useState<string>(() => savedDraft?.recipients ?? "");
  const [testRecipient, setTestRecipient] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Default 0s between individual emails for fastest throughput
  const [pauseSeconds, setPauseSeconds] = useState<(typeof PAUSE_CHOICES)[number]>(0);

  // Default cooldown between 500-email batches: 30 seconds
  const [batchCooldownSeconds, setBatchCooldownSeconds] = useState<number>(
    DEFAULT_BATCH_COOLDOWN_SECONDS,
  );

  // Auto-save settings to local storage as you type
  useEffect(() => writeSmtp(smtp), [smtp]);
  useEffect(() => {
    writeDraft({
      subject: letter.subject,
      html: letter.html,
      text: letter.text,
      emailUrl: letter.emailUrl,
      recipients: rawRecipients,
    });
  }, [letter, rawRecipients]);

  // Keep portInput aligned if security option changes port
  useEffect(() => {
    setPortInput(String(smtp.port));
  }, [smtp.port]);

  // Poll for background sender job owned by this browser
  const { data: activeJob } = useQuery({
    queryKey: ["senderJob", ownerKey],
    queryFn: () => getActiveSenderJob({ data: { ownerKey: ownerKey ?? "" } }),
    enabled: Boolean(ownerKey),
        refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "queued" || status === "running" ? 4000 : false;
    },
    },
  });

  // Smart browser nudger: fast when healthy, backs off when cooling down or after an SMTP notice
  useEffect(() => {
    if (!activeJob || (activeJob.status !== "queued" && activeJob.status !== "running")) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      let nextDelayMs = 200;
      try {
        const res = await nudgeSenderProcessor({ data: { jobId: activeJob.id } });
        if (res.waitingCooldown) {
          nextDelayMs = 5000;
        }
      } catch {
        nextDelayMs = 2000;
      } finally {
        if (!cancelled) {
          queryClient.invalidateQueries({ queryKey: ["senderJob", ownerKey] });
          timer = setTimeout(tick, nextDelayMs);
        }
      }
    };

    timer = setTimeout(tick, 200);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeJob?.id, activeJob?.status, ownerKey, queryClient]);

  // Start background job mutation
  const startMutation = useMutation({
    mutationFn: async (recipients: string[]) => {
      if (!ownerKey) throw new Error("Owner key is missing");
      return startSenderJob({
        data: {
          ownerKey,
          smtp,
          letter,
          pauseMs: Math.round(pauseSeconds * 1000),
          batchCooldownSeconds,
          recipients,
        },
      });
    },
    onSuccess: () => {
      toast.success("Background sending started. You can safely close or leave this page.");
      queryClient.invalidateQueries({ queryKey: ["senderJob", ownerKey] });
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to start background sender.");
    },
  });

  // Stop background job mutation
  const stopMutation = useMutation({
    mutationFn: async () => {
      if (!activeJob || !ownerKey) return;
      return stopSenderJob({ data: { jobId: activeJob.id, ownerKey } });
    },
    onSuccess: () => {
      toast.info("Sending stopped.");
      queryClient.invalidateQueries({ queryKey: ["senderJob", ownerKey] });
    },
  });

  // Clear background job mutation
  const clearMutation = useMutation({
    mutationFn: async () => {
      if (!activeJob || !ownerKey) return;
      return clearSenderJob({ data: { jobId: activeJob.id, ownerKey } });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["senderJob", ownerKey] });
    },
  });

  // Parse recipient list from textarea
  const recipients = useMemo(() => {
    return parseEmailList(rawRecipients).filter((e) => !isBlockedProvider(e));
  }, [rawRecipients]);

  const isBackgroundBusy = activeJob?.status === "queued" || activeJob?.status === "running";
  const isBusy = isBackgroundBusy || startMutation.isPending;

  // Single test send
  const handleTestSend = async () => {
    if (!testRecipient) return;
    const clean = testRecipient.trim().toLowerCase();
    if (!clean.includes("@")) {
      toast.error("Enter a valid email address for the test send.");
      return;
    }
    toast.loading("Sending test email...", { id: "test-send" });
    try {
      const res = await sendLetterBatch({
        data: {
          smtp,
          letter,
          pauseMs: 0,
          recipients: [clean],
        },
      });
      if (res.error) {
        toast.error(`Test failed: ${res.error}`, { id: "test-send" });
      } else if (res.results[0]?.ok) {
        toast.success("Test email sent successfully!", { id: "test-send" });
      } else {
        toast.error(`Test failed: ${res.results[0]?.error ?? "Unknown error"}`, {
          id: "test-send",
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Test send failed.", {
        id: "test-send",
      });
    }
  };

  // Start sending button handler
  const handleStartSending = () => {
    if (recipients.length === 0) {
      toast.error("Add at least one recipient email.");
      return;
    }
    if (!smtp.host || !smtp.fromEmail) {
      toast.error("Please fill in your SMTP server host and From email.");
      return;
    }
    if (!letter.subject) {
      toast.error("Please enter an email subject.");
      return;
    }
    if (!letter.html && !letter.text) {
      toast.error("Please provide HTML or plain-text letter content.");
      return;
    }
    startMutation.mutate(recipients);
  };

  // Import file (.csv, .txt)
  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 10 * 1024 * 1024) {
      toast.error("File is too large. Please select a file under 10 MB.");
      e.target.value = "";
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result ?? "");
      const parsed = parseEmailList(text).filter((em) => !isBlockedProvider(em));
      if (parsed.length === 0) {
        toast.error("No valid email addresses found in file.");
        return;
      }
      const existing = new Set(parseEmailList(rawRecipients));
      const toAdd = parsed.filter((em) => !existing.has(em));
      const spaceLeft = Math.max(0, SENDER_LIMIT - existing.size);
      const added = toAdd.slice(0, spaceLeft);

      setRawRecipients((prev) => (prev ? `${prev.trim()}\n${added.join("\n")}` : added.join("\n")));

      if (toAdd.length > spaceLeft) {
        toast.info(
          `Added ${added.length} emails. Reached maximum capacity of ${SENDER_LIMIT.toLocaleString()}.`,
        );
      } else {
        toast.success(`Imported ${added.length} new recipients.`);
      }
    };
    reader.onerror = () => toast.error("Could not read file.");
    reader.readAsText(file);
    e.target.value = "";
  };

  // Add verified emails from storage
  const handleAddVerified = () => {
    try {
      const valid = readVerifiedRecipients().filter((e) => !isBlockedProvider(e));
      if (valid.length === 0) {
        toast.info("No verified valid emails found in local storage.");
        return;
      }
      const existing = new Set(parseEmailList(rawRecipients));
      const toAdd = valid.filter((e) => !existing.has(e));
      const spaceLeft = Math.max(0, SENDER_LIMIT - existing.size);
      const added = toAdd.slice(0, spaceLeft);

      setRawRecipients((prev) => (prev ? `${prev.trim()}\n${added.join("\n")}` : added.join("\n")));
      toast.success(`Added ${added.length} verified emails.`);
    } catch {
      toast.error("Could not read verified emails.");
    }
  };

  // Live preview substitutions using the first recipient
  const previewSample = recipients[0] ?? "contact@acme.com";
  const previewValues = useMemo(
    () => recipientValues(previewSample, letter.emailUrl),
    [previewSample, letter.emailUrl],
  );
  const previewSubject = useMemo(
    () => fillPlaceholders(letter.subject, previewValues, false),
    [letter.subject, previewValues],
  );
  const previewHtml = useMemo(
    () => fillPlaceholders(letter.html, previewValues, false),
    [letter.html, previewValues],
  );
  const previewText = useMemo(
    () => fillPlaceholders(letter.text, previewValues, false),
    [letter.text, previewValues],
  );

  // Active job statistics
  const outcomes = (activeJob?.outcomes ?? []) as Outcome[];
  const successful = outcomes.filter((o) => o.ok);
  const failed = outcomes.filter((o) => !o.ok);
  const totalProcessed = outcomes.length;
  const totalRecipients = activeJob?.total_recipients ?? recipients.length;
  const progressPercent =
    totalRecipients > 0 ? Math.round((totalProcessed / totalRecipients) * 100) : 0;

  // Real-time batch cooldown countdown state
  const [cooldownRemainingSec, setCooldownRemainingSec] = useState<number>(0);
  const jobCooldownSec =
    (activeJob as { batch_cooldown_seconds?: number } | null)?.batch_cooldown_seconds ??
    batchCooldownSeconds;

  const isAtBatchBoundary =
    totalProcessed > 0 && totalProcessed < totalRecipients && totalProcessed % SEND_BATCH === 0;

  useEffect(() => {
    if (!activeJob || !isAtBatchBoundary || activeJob.status !== "queued") {
      setCooldownRemainingSec(0);
      return;
    }
    const updatedAt = new Date(activeJob.updated_at).getTime();
    const update = () => {
      const elapsed = Math.floor((Date.now() - updatedAt) / 1000);
      const remaining = Math.max(0, jobCooldownSec - elapsed);
      setCooldownRemainingSec(remaining);
    };
    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [activeJob, isAtBatchBoundary, jobCooldownSec]);

  const isCurrentlyWaitingCooldown = isAtBatchBoundary && cooldownRemainingSec > 0;
  const cooldownMins = Math.floor(cooldownRemainingSec / 60);
  const cooldownSecs = cooldownRemainingSec % 60;
  const cooldownTimerText = `${cooldownMins}m ${cooldownSecs.toString().padStart(2, "0")}s`;

  // Accurate status title
  const statusTitle = isCurrentlyWaitingCooldown
    ? `Batch of ${SEND_BATCH} finished · Next batch in ${cooldownTimerText}`
    : activeJob?.status === "running"
      ? "Sending..."
      : activeJob?.status === "queued"
        ? activeJob.error_message
          ? "Waiting to retry..."
          : "Queued..."
        : activeJob?.status === "finished"
          ? failed.length > 0
            ? "Sending finished with some failed emails"
            : totalProcessed < totalRecipients
              ? "Partially sent (stopped early)"
              : "Sending complete"
          : `Stopped (${activeJob?.status})`;

  return (
    <div className="mx-auto max-w-5xl px-4 py-8">
      <header className="mb-6">
        <h1 className="text-2xl font-bold tracking-tight">Email Sender</h1>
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
                    isCurrentlyWaitingCooldown || activeJob.error_message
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
                  ? `Pausing ${formatCooldownLabel(jobCooldownSec)} between ${SEND_BATCH}-recipient batches.`
                  : isBackgroundBusy
                    ? `Sending in batches of ${SEND_BATCH}. You can safely leave this page and it will keep running.`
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

          {activeJob.error_message && (
            <div className="mt-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
              {activeJob.error_message}
            </div>
          )}

          <div className="mt-4">
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>
                Processed {totalProcessed} of {totalRecipients}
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

          <div className="mt-3 flex gap-4 text-xs">
            <span className="text-green-600 font-medium">✓ {successful.length} sent</span>
            {failed.length > 0 && (
              <span className="text-destructive font-medium">✗ {failed.length} failed</span>
            )}
          </div>
        </section>
      )}

      {/* SMTP Server configuration */}
      <section className="mb-6 rounded-lg border bg-card p-5 shadow-sm">
        <h2 className="text-base font-semibold">SMTP Server Settings</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Settings are saved in your browser and never shared.
        </p>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-3">
          <div>
            <label className="text-xs font-medium text-muted-foreground">Host</label>
            <Input
              className="mt-1"
              disabled={isBusy}
              value={smtp.host}
              placeholder="smtp.example.com"
              onChange={(e) => setSmtp({ ...smtp, host: e.target.value })}
            />
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">Security</label>
            <select
              className="mt-1 flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              disabled={isBusy}
              value={smtp.security}
              onChange={(e) => {
                const sec = e.target.value as SmtpSettings["security"];
                setSmtp({ ...smtp, security: sec, port: PORT_FOR[sec] });
              }}
            >
              <option value="starttls">STARTTLS (port 587)</option>
              <option value="ssl">SSL/TLS (port 465)</option>
              <option value="none">None (port 2525 / 25)</option>
            </select>
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">Port</label>
            <Input
              className="mt-1"
              disabled={isBusy}
              value={portInput}
              placeholder="587"
              onChange={(e) => {
                const val = e.target.value;
                setPortInput(val);
                const parsed = parseInt(val, 10);
                if (!isNaN(parsed) && parsed >= 1 && parsed <= 65535) {
                  setSmtp({ ...smtp, port: parsed });
                }
              }}
            />
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">Username</label>
            <Input
              className="mt-1"
              disabled={isBusy}
              value={smtp.username}
              placeholder="user@example.com"
              onChange={(e) => setSmtp({ ...smtp, username: e.target.value })}
            />
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">Password</label>
            <Input
              type="password"
              className="mt-1"
              disabled={isBusy}
              value={smtp.password}
              placeholder="••••••••"
              onChange={(e) => setSmtp({ ...smtp, password: e.target.value })}
            />
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">From Email</label>
            <Input
              type="email"
              className="mt-1"
              disabled={isBusy}
              value={smtp.fromEmail}
              placeholder="sender@example.com"
              onChange={(e) => setSmtp({ ...smtp, fromEmail: e.target.value })}
            />
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">From Name</label>
            <Input
              className="mt-1"
              disabled={isBusy}
              value={smtp.fromName}
              placeholder="Your Business or Name"
              onChange={(e) => setSmtp({ ...smtp, fromName: e.target.value })}
            />
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">Reply-To (optional)</label>
            <Input
              type="email"
              className="mt-1"
              disabled={isBusy}
              value={smtp.replyTo}
              placeholder="reply@example.com"
              onChange={(e) => setSmtp({ ...smtp, replyTo: e.target.value })}
            />
          </div>
        </div>
      </section>

      {/* Letter composition */}
      <section className="mb-6 rounded-lg border bg-card p-5 shadow-sm">
        <h2 className="text-base font-semibold">Compose Letter</h2>

        <div className="mt-4 space-y-4">
          <div>
            <label className="text-xs font-medium text-muted-foreground">Subject</label>
            <Input
              className="mt-1"
              disabled={isBusy}
              value={letter.subject}
              placeholder="Inquiry for [[-Company-]]"
              onChange={(e) => setLetter({ ...letter, subject: e.target.value })}
            />
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">HTML Letter</label>
            <textarea
              disabled={isBusy}
              value={letter.html}
              placeholder="<p>Hi [[-Company-]],</p><p>We noticed your website at [[-Domain-]]...</p>"
              onChange={(e) => setLetter({ ...letter, html: e.target.value })}
              className="mt-1 flex min-h-[140px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
            />
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">
              Plain Text (optional fallback)
            </label>
            <textarea
              disabled={isBusy}
              value={letter.text}
              placeholder="Hi [[-Company-]],\n\nWe noticed your website at [[-Domain-]]..."
              onChange={(e) => setLetter({ ...letter, text: e.target.value })}
              className="mt-1 flex min-h-[90px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
            />
          </div>

          <div>
            <label className="text-xs font-medium text-muted-foreground">
              [[-Email-URL-]] value (optional)
            </label>
            <Input
              className="mt-1"
              disabled={isBusy}
              value={letter.emailUrl}
              placeholder="https://example.com/unsubscribe?email=[[-Email-]]"
              onChange={(e) => setLetter({ ...letter, emailUrl: e.target.value })}
            />
          </div>
        </div>

        {/* Live Preview */}
        {(previewSubject || previewHtml || previewText) && (
          <div className="mt-5 rounded-md border bg-muted/40 p-4">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span className="font-semibold uppercase tracking-wider">
                Preview for {previewSample}
              </span>
            </div>
            <div className="mt-2 text-sm font-semibold">{previewSubject || "(no subject)"}</div>
            {previewHtml && (
              <div
                className="prose prose-sm mt-2 max-w-none rounded border bg-background p-3 dark:prose-invert"
                dangerouslySetInnerHTML={{ __html: previewHtml }}
              />
            )}
            {previewText && !previewHtml && (
              <pre className="mt-2 whitespace-pre-wrap font-sans text-xs text-muted-foreground">
                {previewText}
              </pre>
            )}
          </div>
        )}
      </section>

      {/* Recipients list */}
      <section className="mb-6 rounded-lg border bg-card p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">
              Recipients ({recipients.length.toLocaleString()})
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              One email per line or separated by commas. Gmail and Outlook addresses are excluded.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="file"
              ref={fileInputRef}
              accept=".csv,.txt"
              className="hidden"
              onChange={handleFileUpload}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={() => fileInputRef.current?.click()}
            >
              Import CSV / TXT
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={isBusy}
              onClick={handleAddVerified}
            >
              Add verified emails
            </Button>
          </div>
        </div>

        <textarea
          disabled={isBusy}
          value={rawRecipients}
          placeholder="contact@company1.com&#10;sales@company2.com"
          onChange={(e) => setRawRecipients(e.target.value)}
          className="mt-3 flex min-h-[120px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
        />

        {/* Pacing controls */}
        <div className="mt-4 flex flex-wrap items-center gap-6">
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
            <span className="text-sm text-muted-foreground">
              Pause between {SEND_BATCH}-email batches:
            </span>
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
              Send test
            </Button>
          </div>

          {/* Bulk send */}
          <Button
            size="lg"
            className="font-semibold"
            disabled={isBusy || recipients.length === 0}
            onClick={handleStartSending}
          >
            {isBackgroundBusy
              ? "Sending in background..."
              : `Send to ${recipients.length.toLocaleString()} recipients`}
          </Button>
        </div>
      </section>

      {/* Outcomes report */}
      {outcomes.length > 0 && (
        <section className="mt-6 rounded-lg border bg-card p-5 shadow-sm">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">Delivery Report ({outcomes.length})</h3>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                const csvData = [
                  ["Email", "Status", "Error"],
                  ...outcomes.map((o) => [o.email, o.ok ? "Sent" : "Failed", o.error ?? ""]),
                ];
                downloadText("sender-report.csv", toCsv(csvData));
              }}
            >
              Download CSV report
            </Button>
          </div>

          <div className="mt-3 max-h-60 overflow-y-auto rounded border text-xs">
            <table className="w-full text-left">
              <thead className="sticky top-0 bg-muted/80 backdrop-blur-xs">
                <tr>
                  <th className="p-2 font-medium">Email</th>
                  <th className="p-2 font-medium">Status</th>
                  <th className="p-2 font-medium">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {outcomes.map((o, idx) => (
                  <tr key={idx} className={o.ok ? "" : "bg-destructive/5"}>
                    <td className="p-2 font-mono">{o.email}</td>
                    <td className="p-2">
                      <span
                        className={`inline-flex rounded px-1.5 py-0.5 font-medium ${
                          o.ok
                            ? "bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300"
                            : "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300"
                        }`}
                      >
                        {o.ok ? "Sent" : "Failed"}
                      </span>
                    </td>
                    <td className="p-2 text-muted-foreground">{o.error ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
