// Server-only Sender REST API integration.
// Keep the API token in server secrets.

import {
  fillPlaceholders,
  htmlToText,
  recipientValues,
  type Letter,
} from "./mail";

export type SenderResult = {
  email: string;
  ok: boolean;
  error?: string;
  messageId?: string;
};

function getSenderConfig() {
  const token = process.env.SENDER_API_TOKEN?.trim();

  const fromEmail = (
    process.env.SENDER_FROM_EMAIL ?? "support@bidexbank.com"
  ).trim();

  const fromName = (
    process.env.SENDER_FROM_NAME ?? "Bidex App"
  ).trim();

  if (!token) {
    throw new Error(
      "Sender API is not configured. Add SENDER_API_TOKEN to the server environment.",
    );
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fromEmail)) {
    throw new Error(
      "SENDER_FROM_EMAIL must be a valid email address.",
    );
  }

  if (!fromName) {
    throw new Error("SENDER_FROM_NAME cannot be empty.");
  }

  return {
    token,
    fromEmail,
    fromName,
  };
}

function extractError(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const value = body as {
      message?: unknown;
      errors?: unknown;
    };

    if (
      typeof value.message === "string" &&
      value.message.trim()
    ) {
      return value.message.slice(0, 400);
    }

    if (value.errors) {
      return JSON.stringify(value.errors).slice(0, 400);
    }
  }

  if (status === 401) {
    return "Sender API rejected the token. Check SENDER_API_TOKEN.";
  }

  if (status === 422 || status === 400) {
    return "Sender API rejected the message fields. Check the sender address and message content.";
  }

  if (status === 429) {
    return "Sender API rate limit reached. Slow down and try again later.";
  }

  return `Sender API returned HTTP ${status}.`;
}

export async function sendWithSender(
  letter: Letter,
  recipient: string,
): Promise<SenderResult> {
  let config: ReturnType<typeof getSenderConfig>;

  try {
    config = getSenderConfig();
  } catch (error) {
    return {
      email: recipient,
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "Sender API configuration is missing.",
    };
  }

  const values = recipientValues(
    recipient,
    letter.emailUrl,
  );

  const subject = fillPlaceholders(
    letter.subject,
    values,
    false,
  );

  const html = fillPlaceholders(
    letter.html,
    values,
    true,
  );

  const text = fillPlaceholders(
    letter.text,
    values,
    false,
  );

  const plainText = text.trim()
    ? text
    : htmlToText(html);

  const payload = {
    from: {
      email: config.fromEmail,
      name: config.fromName,
    },

    to: {
      email: recipient,
    },

    subject,

    ...(html.trim() ? { html } : {}),

    ...(plainText.trim()
      ? { text: plainText }
      : {}),
  };

  try {
    const response = await fetch(
      "https://api.sender.net/v2/message/send",
      {
        method: "POST",

        headers: {
          Authorization: `Bearer ${config.token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },

        body: JSON.stringify(payload),
      },
    );

    const raw = await response.text();

    let body: unknown = null;

    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw.slice(0, 400);
      }
    }

    if (!response.ok) {
      console.error("Sender API send failed:", {
        status: response.status,
        recipient,
        body,
      });

      return {
        email: recipient,
        ok: false,
        error: extractError(body, response.status),
      };
    }

    const data =
      body && typeof body === "object"
        ? (body as {
            data?: { id?: unknown };
            id?: unknown;
          })
        : undefined;

    const messageId =
      typeof data?.data?.id === "string"
        ? data.data.id
        : typeof data?.id === "string"
          ? data.id
          : undefined;

    return {
      email: recipient,
      ok: true,
      ...(messageId ? { messageId } : {}),
    };
  } catch (error) {
    console.error("Sender API request failed:", error);

    return {
      email: recipient,
      ok: false,
      error: "Could not connect to Sender's email API.",
    };
  }
  }
