import { describe, expect, it, vi } from "vitest";
import { runSenderQueue } from "@/lib/sender-queue";
import { SENDER_LIMIT } from "@/lib/mail";

describe("Sender queue", () => {
  it("allows 100,000 recipients", () => expect(SENDER_LIMIT).toBe(100_000));

  it("sends groups of 1000 without duplicates", async () => {
    const recipients = Array.from({ length: 2003 }, (_, i) => `user${i}@acme.io`);
    const send = vi.fn(async (emails: string[]) => ({
      results: emails.map((email) => ({ email, ok: true })),
    }));
    const record = vi.fn();
    expect(
      await runSenderQueue({ recipients, pauseMs: 0, stopped: () => false, send, record }),
    ).toBe("finished");
    expect(send.mock.calls.map(([emails]) => emails.length)).toEqual([1000, 1000, 3]);
    expect(send.mock.calls.flatMap(([emails]) => emails)).toEqual(recipients);
  });

  it("does not send the next group if stopped during the pause", async () => {
    let stopped = false;
    const send = vi.fn(async (emails: string[]) => ({
      results: emails.map((email) => ({ email, ok: true })),
    }));
    const result = await runSenderQueue({
      recipients: Array.from({ length: 1001 }, (_, i) => `u${i}@acme.io`),
      pauseMs: 1000,
      stopped: () => stopped,
      send,
      record: vi.fn(),
      wait: async () => {
        stopped = true;
      },
    });
    expect(result).toBe("stopped");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("records a connection failure for the attempted group and stops", async () => {
    const send = vi.fn(async () => ({ results: [], error: "Password rejected" }));
    const record = vi.fn();
    expect(
      await runSenderQueue({
        recipients: ["a@acme.io"],
        pauseMs: 0,
        stopped: () => false,
        send,
        record,
      }),
    ).toBe("failed");
    expect(record).toHaveBeenCalledWith([
      { email: "a@acme.io", ok: false, error: "Password rejected" },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never retries an uncertain network failure", async () => {
    const send = vi.fn(async () => {
      throw new Error("Lost response");
    });
    await expect(
      runSenderQueue({
        recipients: ["a@acme.io"],
        pauseMs: 0,
        stopped: () => false,
        send,
        record: vi.fn(),
      }),
    ).rejects.toThrow("Lost response");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
