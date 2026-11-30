import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { verifyEmailList } from "./verify.server";

const input = z.object({ emails: z.array(z.string().max(320)).min(1).max(25) });

export const verifyEmails = createServerFn({ method: "POST" })
  .inputValidator((d) => input.parse(d))
  .handler(async ({ data }) => verifyEmailList(data.emails));
