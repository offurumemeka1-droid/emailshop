import { SEND_BATCH } from "./mail";

export type SendOutcome = { email: string; ok: boolean; error?: string };
type BatchResult = { results: SendOutcome[]; error?: string };

/** Never retry automatically: a lost response may still mean the mail was accepted. */
export async function runSenderQueue(options: {
  recipients: string[];
  pauseMs: number;
  stopped: () => boolean;
  send: (recipients: string[]) => Promise<BatchResult>;
  record: (results: SendOutcome[]) => void;
  wait?: (ms: number) => Promise<void>;
}): Promise<"finished" | "stopped" | "failed"> {
  const wait = options.wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let i = 0; i < options.recipients.length; i += SEND_BATCH) {
    if (options.stopped()) return "stopped";
    if (i > 0 && options.pauseMs > 0) await wait(options.pauseMs);
    if (options.stopped()) return "stopped";
    const batch = options.recipients.slice(i, i + SEND_BATCH);
    const result = await options.send(batch);
    options.record(
      result.error
        ? batch.map((email) => ({ email, ok: false, error: result.error ?? "Connection failed." }))
        : result.results,
    );
    if (result.error) return "failed";
  }
  return options.stopped() ? "stopped" : "finished";
}
