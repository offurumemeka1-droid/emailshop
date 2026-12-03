import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { letterSchema, SEND_BATCH, smtpSchema } from "./mail";
import { sendLetters } from "./smtp.server";

// No accounts: the visitor's own mail server settings travel with each request and are never stored on the server.
const input = z.object({
  smtp: smtpSchema,
  letter: letterSchema,
  recipients: z.array(z.email().max(320)).min(1).max(SEND_BATCH),
  pauseMs: z.number().int().min(0).max(5000),
});

export const sendLetterBatch = createServerFn({ method: "POST" })
  .inputValidator((d) => input.parse(d))
  .handler(async ({ data }) => sendLetters(data.smtp, data.letter, data.recipients, data.pauseMs));
