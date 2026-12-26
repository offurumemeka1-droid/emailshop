// Minimal SMTP client over plain sockets: implicit TLS (465), STARTTLS (587) or none.
import net from "node:net";
import tls from "node:tls";
import {
  buildMime,
  fillPlaceholders,
  recipientValues,
  type Letter,
  type SmtpSettings,
} from "./mail";

const DEFAULT_TIMEOUT_MS = 15_000;
const QUIT_TIMEOUT_MS = 1_000;

type Reply = { code: number; text: string };
type Sock = net.Socket | tls.TLSSocket;

export class SmtpError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

export class Connection {
  private buffer = "";
  private lines: string[] = [];
  private replies: Reply[] = [];
  private waiting: ((r: Reply | Error) => void) | null = null;
  private failure: Error | null = null;
  private socket: Sock;
  private readonly timeoutMs: number;
  private readonly onData = (chunk: Buffer | string) => this.feed(chunk.toString());
  private readonly onError = (err: Error) => this.fail(err);
  private readonly onClose = () => this.fail(new Error("Connection closed by the server"));

  constructor(socket: Sock, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.socket = socket;
    this.timeoutMs = timeoutMs;
    this.attach(socket);
  }

  private attach(socket: Sock) {
    socket.setEncoding?.("utf8");
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  private detach(socket: Sock) {
    socket.off("data", this.onData);
    socket.off("error", this.onError);
    socket.off("close", this.onClose);
  }

  private fail(err: Error) {
    this.failure ??= err;
    const w = this.waiting;
    this.waiting = null;
    w?.(err);
  }

  private feed(text: string) {
    this.buffer += text;
    if (this.buffer.length > 65_536) {
      this.fail(new Error("The mail server sent an oversized reply"));
      this.socket.destroy();
      return;
    }
    let i: number;
    while ((i = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, i).replace(/\r$/, "");
      this.buffer = this.buffer.slice(i + 1);
      this.lines.push(line);
      if (this.lines.length > 100 || this.replies.length > 100) {
        this.fail(new Error("The mail server sent an oversized reply"));
        this.socket.destroy();
        return;
      }
      // "250-..." continues, "250 ..." ends a reply
      if (/^\d{3}(?: |$)/.test(line)) {
        const reply = {
          code: Number(line.slice(0, 3)),
          text: this.lines.map((l) => l.slice(4)).join("\n"),
        };
        this.lines = [];
        const w = this.waiting;
        this.waiting = null;
        if (w) w(reply);
        else this.replies.push(reply);
      }
    }
  }

  read(timeoutOverrideMs?: number): Promise<Reply> {
    if (this.failure) return Promise.reject(this.failure);
    const queued = this.replies.shift();
    if (queued) return Promise.resolve(queued);
    const waitMs = timeoutOverrideMs ?? this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error("The mail server took too long to answer"));
        this.socket.destroy();
      }, waitMs);
      this.waiting = (r) => {
        clearTimeout(timer);
        if (r instanceof Error) reject(r);
        else resolve(r);
      };
    });
  }

  async command(line: string, expect: number[], timeoutOverrideMs?: number): Promise<Reply> {
    const reply = this.expect(expect, timeoutOverrideMs);
    this.socket.write(`${line}\r\n`);
    return reply;
  }

  async expect(codes: number[], timeoutOverrideMs?: number): Promise<Reply> {
    const reply = await this.read(timeoutOverrideMs);
    if (!codes.includes(reply.code))
      throw new SmtpError(reply.text || `Server replied ${reply.code}`, reply.code);
    return reply;
  }

  write(data: string) {
    this.socket.write(data);
  }

  async upgrade(host: string) {
    const plain = this.socket;
    this.detach(plain);
    const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const timer = setTimeout(() => {
        s.destroy();
        reject(new Error("Secure connection timed out"));
      }, this.timeoutMs);
      const failed = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      const s = tls.connect({ socket: plain as net.Socket, servername: host }, () => {
        clearTimeout(timer);
        s.off("error", failed);
        resolve(s);
      });
      s.once("error", failed);
    });
    this.socket = secure;
    this.attach(secure);
  }

  close() {
    this.detach(this.socket);
    this.socket.on("error", () => {});
    this.socket.destroy();
  }
}

function open(s: SmtpSettings, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Sock> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("Couldn't reach the mail server"));
    }, timeoutMs);
    const done = (sock: Sock) => {
      clearTimeout(timer);
      sock.off("error", fail);
      resolve(sock);
    };
    const fail = (err: Error) => {
      clearTimeout(timer);
      reject(err);
    };
    const sock: Sock =
      s.security === "ssl"
        ? tls.connect({ host: s.host, port: s.port, servername: s.host }, () => done(sock))
        : net.connect({ host: s.host, port: s.port }, () => done(sock));
    sock.once("error", fail);
  });
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

/** Identifies client domain for EHLO/HELO; never falls back to "localhost" to avoid spam filters. */
export function resolveHeloName(fromEmail: string, host: string): string {
  const domain = fromEmail.split("@")[1]?.trim();
  if (domain && domain.includes(".")) return domain;
  if (host && host.includes(".")) return host;
  return "client.mail";
}

/** Plain words for what went wrong, without raw server output. */
export function friendlyError(err: unknown): string {
  if (err instanceof SmtpError) {
    if (err.code === 535 || err.code === 534)
      return "The mail server rejected the username or password.";
    if (err.code === 530)
      return "The mail server needs a username and password, or a secure connection.";
    if (err.code === 550 || err.code === 551 || err.code === 553)
      return "The mail server rejected the sender or recipient address.";
    if (err.code === 452 || err.code === 421)
      return "The mail server is temporarily unavailable or its sending limit was reached.";
    return `The mail server refused the request (SMTP ${err.code}).`;
  }
  const msg = err instanceof Error ? err.message : "";
  if (/ENOTFOUND|getaddrinfo|EAI_AGAIN/i.test(msg))
    return "That mail server address couldn't be found.";
  if (/ECONNREFUSED/i.test(msg)) return "The mail server refused the connection. Check the port.";
  if (/certificate|ssl|tls|wrong version/i.test(msg))
    return "Secure connection failed. Try the other security option (SSL/TLS on 465, STARTTLS on 587).";
  if (/too long|reach|timed? ?out|ETIMEDOUT/i.test(msg))
    return "The mail server didn't answer. Check the server address and port (port 25 is usually blocked).";
  if (/closed/i.test(msg)) return "The mail server closed the connection.";
  return "Couldn't send through this mail server. Check the settings.";
}

export type SendResult = { email: string; ok: boolean; error?: string };

/** Opens one connection, signs in, sends the letter to each recipient, and reports each outcome. */
export async function sendLetters(
  s: SmtpSettings,
  letter: Letter,
  recipients: string[],
  pauseMs: number,
  onResult?: (result: SendResult, index: number) => Promise<void> | void,
  options?: { shouldStop?: () => boolean; timeoutMs?: number },
): Promise<{ results: SendResult[]; error?: string }> {
  let conn: Connection | null = null;
  const helloName = resolveHeloName(s.fromEmail, s.host);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  try {
    conn = new Connection(await open(s, timeoutMs), timeoutMs);
    await conn.expect([220]);
    let hello = await conn.command(`EHLO ${helloName}`, [250]);
    if (s.security === "starttls") {
      await conn.command("STARTTLS", [220]);
      await conn.upgrade(s.host);
      hello = await conn.command(`EHLO ${helloName}`, [250]);
    }
    if (s.username) {
      const methods =
        hello.text
          .match(/^AUTH[= ](.+)$/im)?.[1]
          ?.toUpperCase()
          .split(/\s+/) ?? [];
      if (!methods.includes("PLAIN") && methods.includes("LOGIN")) {
        await conn.command("AUTH LOGIN", [334]);
        await conn.command(b64(s.username), [334]);
        await conn.command(b64(s.password), [235]);
      } else {
        const credentials = b64(`\0${s.username}\0${s.password}`);
        const auth = await conn.command(`AUTH PLAIN ${credentials}`, [235, 334]);
        if (auth.code === 334) await conn.command(credentials, [235]);
      }
    }
  } catch (err) {
    conn?.close();
    return { results: [], error: friendlyError(err) };
  }

  const results: SendResult[] = [];
  const domain = helloName;

  for (const [i, to] of recipients.entries()) {
    if (options?.shouldStop?.()) break;
    if (i > 0 && pauseMs > 0) await new Promise((r) => setTimeout(r, pauseMs));
    if (options?.shouldStop?.()) break;
    const values = recipientValues(to, letter.emailUrl);
    try {
      await conn.command(`MAIL FROM:<${s.fromEmail}>`, [250]);
      await conn.command(`RCPT TO:<${to}>`, [250, 251]);
      await conn.command("DATA", [354]);
      const id = crypto.randomUUID();
      conn.write(
        buildMime({
          fromEmail: s.fromEmail,
          fromName: s.fromName,
          to,
          replyTo: s.replyTo,
          subject: fillPlaceholders(letter.subject, values, false),
          html: fillPlaceholders(letter.html, values, true),
          text: fillPlaceholders(letter.text, values, false),
          messageId: `${id}@${domain}`,
          boundary: `es-${id}`,
          date: new Date(),
        }),
      );
      await conn.command(".", [250]);
      const result = { email: to, ok: true };
      results.push(result);
      await onResult?.(result, i);
    } catch (err) {
      const result = { email: to, ok: false, error: friendlyError(err) };
      results.push(result);
      await onResult?.(result, i);
      if (!(err instanceof SmtpError)) {
        // The connection itself broke: the rest of this group can't go out.
        for (const [restIndex, rest] of recipients.slice(i + 1).entries()) {
          const failed = { email: rest, ok: false, error: friendlyError(err) };
          results.push(failed);
          await onResult?.(failed, i + restIndex + 1);
        }
        break;
      }
    }
  }

  try {
    await conn.command("QUIT", [221], QUIT_TIMEOUT_MS);
  } catch {
    // connection already ended
  } finally {
    conn.close();
  }

  return { results };
}
