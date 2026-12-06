
// src/lib/sender-api.server.ts

import {
  fillPlaceholders,
  recipientValues,
  type Letter,
} from "./mail";

type SenderResult = {
  email: string;
  ok: boolean;
  error?: string;
  response?: unknown;
};

function getSenderConfig() {
  const token = process.env.SENDER_API_TOKEN;

  if (!token) {
    throw new Error(
      "Sender API token is missing. Configure SENDER_API_TOKEN in server secrets.",
    );
  }

  return {
    token,
    fromEmail:
      process.env.SENDER_FROM_EMAIL ?? "support@bidexbank.com",
    fromName:
      process.env.SENDER_FROM_NAME ?? "Bidex App",
  };
}

function safeErrorMessage(body: unknown, status: number): string {
  if (body && typeof body === "object") {
    const data = body as {
      message?: unknown;
      errors?: unknown;
    };

    if (typeof data.message === "string") {
      return data.message.slice(0, 500);
    }

    if (data.errors) {
      return JSON.stringify(data.errors).slice(0, 500);
    }
  }

  return `Sender API returned HTTP ${status}`;
}

export async function sendWithSender(
  letter: Letter,
  recipient: string,
): Promise<SenderResult> {
  const config = getSenderConfig();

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
    ...(text.trim() ? { text } : {}),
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
        },
        body: JSON.stringify(payload),
      },
    );

    const responseBody = await response
      .json()
      .catch(() => null);

    if (!response.ok) {
      console.error("Sender API rejected email:", {
        status: response.status,
        body: responseBody,
      });

      return {
        email: recipient,
        ok: false,
        error: safeErrorMessage(
          responseBody,
          response.status,
        ),
      };
    }

    return {
      email: recipient,
      ok: true,
      response: responseBody,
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
