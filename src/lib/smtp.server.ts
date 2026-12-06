
// src/lib/smtp.server.ts

// SMTP client supporting implicit TLS (465), STARTTLS (587/2525), or no encryption.
import net from "node:net";
import tls from "node:tls";

import {
  buildMime,
  fillPlaceholders,
  recipientValues,
  type Letter,
  type SmtpSettings,
} from "./mail";

const TIMEOUT_MS = 25_000;

type Reply = {
  code: number;
  text: string;
};

type Sock = net.Socket | tls.TLSSocket;

type WaitingReply = {
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class SmtpError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = "SmtpError";
  }
}

class Connection {
  private buffer = "";
  private lines: string[] = [];

  // Completed replies are retained until read() consumes them.
  private replies: Reply[] = [];

  private waiting: WaitingReply | null = null;
  private failure: Error | null = null;

  private socket: Sock;

  private readonly onData = (chunk: Buffer | string) => {
    this.feed(chunk.toString());
  };

  private readonly onError = (error: Error) => {
    this.fail(error);
  };

  private readonly onClose = () => {
    this.fail(new Error("Connection closed by the server"));
  };

  constructor(socket: Sock) {
    this.socket = socket;
    this.attach(socket);
  }

  private attach(socket: Sock) {
    socket.setEncoding("utf8");
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  private detach(socket: Sock) {
    socket.off("data", this.onData);
    socket.off("error", this.onError);
    socket.off("close", this.onClose);
  }

  private fail(error: Error) {
    this.failure ??= error;

    const current = this.waiting;
    this.waiting = null;

    if (current) {
      clearTimeout(current.timer);
      current.reject(error);
    }
  }

  private deliver(reply: Reply) {
    const current = this.waiting;

    if (current) {
      this.waiting = null;
      clearTimeout(current.timer);
      current.resolve(reply);
    } else {
      // Do not lose replies that arrive before read() is called.
      this.replies.push(reply);
    }
  }

  private feed(text: string) {
    this.buffer += text;

    let index: number;

    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");

      this.buffer = this.buffer.slice(index + 1);
      this.lines.push(line);

      // SMTP multiline replies use "250-".
      // The final line uses "250 ".
      if (/^\d{3}(?: |$)/.test(line)) {
        const reply: Reply = {
          code: Number(line.slice(0, 3)),
          text: this.lines
            .map((item) => item.slice(4))
            .join("\n"),
        };

        this.lines = [];
        this.deliver(reply);
      }
    }
  }

  read(): Promise<Reply> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }

    // Return a reply that arrived before read() started.
    const queued = this.replies.shift();

    if (queued) {
      return Promise.resolve(queued);
    }

    if (this.waiting) {
      return Promise.reject(
        new Error("An SMTP response is already being awaited"),
      );
    }

    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiting?.timer === timer) {
          this.waiting = null;
        }

        reject(
          new Error("The mail server took too long to answer"),
        );
      }, TIMEOUT_MS);

      this.waiting = {
        resolve,
        reject,
        timer,
      };
    });
  }

  async expect(codes: number[]): Promise<Reply> {
    const reply = await this.read();

    if (!codes.includes(reply.code)) {
      throw new SmtpError(
        reply.text || `Server replied ${reply.code}`,
        reply.code,
      );
    }

    return reply;
  }

  async command(
    line: string,
    expectedCodes: number[],
  ): Promise<Reply> {
    // Register the response listener BEFORE writing the command.
    const response = this.expect(expectedCodes);

    try {
      this.socket.write(`${line}\r\n`);
    } catch (error) {
      this.fail(
        error instanceof Error
          ? error
          : new Error("Failed to write SMTP command"),
      );
    }

    return response;
  }

  write(data: string) {
    this.socket.write(data);
  }

  async upgrade(host: string) {
    const plainSocket = this.socket;

    this.detach(plainSocket);

    const secureSocket = await new Promise<tls.TLSSocket>(
      (resolve, reject) => {
        const socket = tls.connect(
          {
            socket: plainSocket as net.Socket,
            servername: host,
          },
          () => {
            socket.off("error", reject);
            resolve(socket);
          },
        );

        socket.once("error", reject);
      },
    );

    this.socket = secureSocket;
    this.attach(secureSocket);
  }

  close() {
    this.detach(this.socket);

    this.socket.on("error", () => {});
    this.socket.end();
  }
}

function open(settings: SmtpSettings): Promise<Sock> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Couldn't reach the mail server"));
    }, TIMEOUT_MS);

    const fail = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };

    const done = (socket: Sock) => {
      clearTimeout(timer);
      socket.off("error", fail);
      resolve(socket);
    };

    const socket: Sock =
      settings.security === "ssl"
        ? tls.connect(
            {
              host: settings.host,
              port: settings.port,
              servername: settings.host,
            },
            () => done(socket),
          )
        : net.connect(
            {
              host: settings.host,
              port: settings.port,
            },
            () => done(socket),
          );

    socket.once("error", fail);
  });
}

const b64 = (value: string) =>
  Buffer.from(value, "utf8").toString("base64");

/**
 * Convert SMTP errors into safe, readable messages.
 * Do not expose usernames, passwords, or raw credentials.
 */
export function friendlyError(error: unknown): string {
  if (error instanceof SmtpError) {
    if (error.code === 535 || error.code === 534) {
      return "The mail server rejected the username or password.";
    }

    if (error.code === 530) {
      return "The mail server requires authentication or a secure connection.";
    }

    if (error.code === 550 || error.code === 553) {
      return "The mail server rejected the sender or recipient address.";
    }

    return `The mail server refused: ${
      error.message.split("\n")[0]?.slice(0, 160) ?? error.code
    }`;
  }

  const message =
    error instanceof Error ? error.message : "";

  if (/ENOTFOUND|getaddrinfo|EAI_AGAIN/i.test(message)) {
    return "That mail server address couldn't be found.";
  }

  if (/ECONNREFUSED/i.test(message)) {
    return "The mail server refused the connection. Check the port.";
  }

  if (/certificate|ssl|tls|wrong version/i.test(message)) {
    return "The secure connection failed. Check the TLS security setting and port.";
  }

  if (/too long|reach|timed? ?out|ETIMEDOUT/i.test(message)) {
    return "The mail server didn't answer. Check the server address and port.";
  }

  if (/closed/i.test(message)) {
    return "The mail server closed the connection.";
  }

  return "Couldn't send through this mail server. Check the settings.";
}

export type SendResult = {
  email: string;
  ok: boolean;
  error?: string;
};

/**
 * Authenticate with an SMTP server and send a letter to recipients.
 */
export async function sendLetters(
  settings: SmtpSettings,
  letter: Letter,
  recipients: string[],
  pauseMs: number,
): Promise<{
  results: SendResult[];
  error?: string;
}> {
  let connection: Connection | null = null;

  // Establish connection and authenticate.
  try {
    connection = new Connection(await open(settings));

    // Initial SMTP greeting.
    await connection.expect([220]);

    const helloName =
      settings.fromEmail.split("@")[1] ?? "localhost";

    // Identify the client.
    await connection.command(`EHLO ${helloName}`, [250]);

    // Upgrade the connection to TLS when STARTTLS is selected.
    if (settings.security === "starttls") {
      await connection.command("STARTTLS", [220]);

      await connection.upgrade(settings.host);

      // EHLO must be repeated after STARTTLS.
      await connection.command(`EHLO ${helloName}`, [250]);
    }

    // Authenticate when credentials are provided.
    if (settings.username) {
      if (settings.authMethod === "login") {
        // AUTH LOGIN authentication.
        await connection.command("AUTH LOGIN", [334]);

        await connection.command(
          b64(settings.username),
          [334],
        );

        await connection.command(
          b64(settings.password),
          [235],
        );
      } else {
        // AUTH PLAIN authentication.
        const credentials = b64(
          `\0${settings.username}\0${settings.password}`,
        );

        const authReply = await connection.command(
          `AUTH PLAIN ${credentials}`,
          [235, 334],
        );

        // Some servers request the PLAIN response separately.
        if (authReply.code === 334) {
          await connection.command(
            credentials,
            [235],
          );
        }
      }
    }
  } catch (error) {
    console.error("SMTP connection/authentication failed:", error);

    connection?.close();

    return {
      results: [],
      error: friendlyError(error),
    };
  }

  const results: SendResult[] = [];

  const domain =
    settings.fromEmail.split("@")[1] ?? "localhost";

  // Send to each recipient.
  for (const [index, recipient] of recipients.entries()) {
    if (index > 0 && pauseMs > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, pauseMs),
      );
    }

    const values = recipientValues(
      recipient,
      letter.emailUrl,
    );

    try {
      // Start an SMTP mail transaction.
      await connection.command(
        `MAIL FROM:<${settings.fromEmail}>`,
        [250],
      );

      await connection.command(
        `RCPT TO:<${recipient}>`,
        [250, 251],
      );

      // Ask the server to accept the message content.
      await connection.command("DATA", [354]);

      const id = crypto.randomUUID();

      const mime = buildMime({
        fromEmail: settings.fromEmail,
        fromName: settings.fromName,
        to: recipient,
        replyTo: settings.replyTo,
        subject: fillPlaceholders(
          letter.subject,
          values,
          false,
        ),
        html: fillPlaceholders(
          letter.html,
          values,
          true,
        ),
        text: fillPlaceholders(
          letter.text,
          values,
          false,
        ),
        messageId: `${id}@${domain}`,
        boundary: `es-${id}`,
        date: new Date(),
      });

      // Send the complete MIME message.
      connection.write(mime);

      // End DATA and wait for the server's acceptance.
      await connection.command(".", [250]);

      results.push({
        email: recipient,
        ok: true,
      });
    } catch (error) {
      results.push({
        email: recipient,
        ok: false,
        error: friendlyError(error),
      });

      if (!(error instanceof SmtpError)) {
        // The connection itself failed. Remaining recipients
        // cannot be sent over this connection.
        for (const remaining of recipients.slice(index + 1)) {
          results.push({
            email: remaining,
            ok: false,
            error: friendlyError(error),
          });
        }

        connection.close();

        return { results };
      }

      // Reset the SMTP transaction before the next recipient.
      await connection.command("RSET", [250]).catch(() => {});
    }
  }

  // Close the SMTP session gracefully.
  await connection.command("QUIT", [221]).catch(() => {});

  connection.close();

  return { results };
}
