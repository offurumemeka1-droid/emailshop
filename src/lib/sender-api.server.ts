
type SenderEmailInput = {
  to: string;
  subject: string;
  html: string;
  text?: string;
};

export async function sendWithSender(
  email: SenderEmailInput,
) {
  const token = process.env.SENDER_API_TOKEN;

  if (!token) {
    throw new Error("Sender API token is not configured");
  }

  const response = await fetch(
    "https://api.sender.net/v2/message/send",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        from: {
          email: "support@bidexbank.com",
          name: "Bidex App",
        },
        to: {
          email: email.to,
        },
        subject: email.subject,
        html: email.html,
        text: email.text ?? "",
      }),
    },
  );

  const result = await response.json().catch(() => null);

  if (!response.ok) {
    console.error("Sender API error:", {
      status: response.status,
      response: result,
    });

    throw new Error(
      `Sender rejected the email (HTTP ${response.status})`,
    );
  }

  return result;
}
