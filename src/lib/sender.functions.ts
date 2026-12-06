
// src/lib/sender.functions.ts

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import {
  letterSchema,
  SEND_BATCH,
  smtpSchema,
} from "./mail";

import { sendWithSender } from "./sender-api.server";

const input = z.object({
  // Retained temporarily because the existing frontend
  // still submits and validates these SMTP settings.
  // They are no longer used to send email.
  smtp: smtpSchema,

  letter: letterSchema,

  recipients: z
    .array(z.email().max(320))
    .min(1)
    .max(SEND_BATCH),

  pauseMs: z.number().int().min(0).max(5000),
});

export const sendLetterBatch = createServerFn({
  method: "POST",
})
  .inputValidator((data) => input.parse(data))
  .handler(async ({ data }) => {
    const results = [];

    for (const [index, recipient] of data.recipients.entries()) {
      if (index > 0 && data.pauseMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, data.pauseMs),
        );
      }

      const result = await sendWithSender(
        data.letter,
        recipient,
      );

      results.push(result);
    }

    return { results };
  });
