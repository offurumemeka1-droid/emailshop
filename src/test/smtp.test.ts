import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Connection, friendlyError, sendLetters, SmtpError } from "@/lib/smtp.server";
import { EMPTY_SMTP } from "@/lib/mail";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function smtpServer(method: "PLAIN" | "LOGIN", challenge = false, rejectAuth = false) {
  const commands: string[] = [];
  const messages: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    socket.write("220 test SMTP\r\n");
    let buffer = "";
    let body: string[] | null = null;
    let authStep = 0;
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (body) {
          if (line === ".") {
            messages.push(body.join("\r\n"));
            body = null;
            socket.write("250 accepted\r\n");
          } else body.push(line);
          continue;
        }
        commands.push(line);
        if (line.startsWith("EHLO")) socket.write(`250-test\r\n250 AUTH ${method}\r\n`);
        else if (line === "AUTH LOGIN") {
          authStep = 1;
          socket.write("334 username\r\n");
        } else if (authStep === 1) {
          authStep = 2;
          socket.write("334 password\r\n");
        } else if (authStep === 2 || authStep === 3) {
          authStep = 0;
          socket.write(rejectAuth ? "535 rejected\r\n" : "235 authenticated\r\n");
        } else if (line.startsWith("AUTH PLAIN")) {
          if (challenge) {
            authStep = 3;
            socket.write("334 continue\r\n");
          } else socket.write(rejectAuth ? "535 rejected\r\n" : "235 authenticated\r\n");
        } else if (line === "DATA") {
          body = [];
          socket.write("354 continue\r\n");
        } else if (line === "QUIT") socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server port");
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  return { port: address.port, commands, messages };
}

describe("SMTP connection", () => {
  it("does not drop replies received before read or together in one chunk", async () => {
    const socket = new net.Socket();
    const connection = new Connection(socket);
    socket.emit("data", "220 greeting\r\n250-test\r\n250 AUTH LOGIN\r\n");
    expect(await connection.expect([220])).toEqual({ code: 220, text: "greeting" });
    expect(await connection.expect([250])).toEqual({ code: 250, text: "test\nAUTH LOGIN" });
    connection.close();
  });

  for (const method of ["PLAIN", "LOGIN"] as const) {
    it(`authenticates automatically with ${method} and sends personalized plain text`, async () => {
      const server = await smtpServer(method, method === "PLAIN");
      const result = await sendLetters(
        {
          ...EMPTY_SMTP,
          host: "127.0.0.1",
          port: server.port,
          security: "none",
          username: "test",
          password: "test",
          fromEmail: "hello@acme.io",
        },
        { subject: "For [[-Domain-]]", html: "", text: "Dear [[-Email-]]", emailUrl: "" },
        ["person@acme.io"],
        0,
      );
      expect(result).toEqual({ results: [{ email: "person@acme.io", ok: true }] });
      expect(server.commands.some((c) => c.startsWith(`AUTH ${method}`))).toBe(true);
      expect(server.messages[0]).toContain("Subject: For acme.io");
      expect(server.messages[0]).toContain("Dear person@acme.io");
    });
  }

  it("reports authentication rejection without sending a message", async () => {
    const server = await smtpServer("PLAIN", false, true);
    const result = await sendLetters(
      {
        ...EMPTY_SMTP,
        host: "127.0.0.1",
        port: server.port,
        security: "none",
        username: "test",
        password: "test",
        fromEmail: "hello@acme.io",
      },
      { subject: "Test", html: "", text: "Test", emailUrl: "" },
      ["person@acme.io"],
      0,
    );
    expect(result.error).toBe("The mail server rejected the username or password.");
    expect(server.messages).toHaveLength(0);
  });

  it("never exposes raw mail server replies", () => {
    expect(friendlyError(new SmtpError("Sensitive provider output", 554))).toBe(
      "The mail server refused the request (SMTP 554).",
    );
  });
});
