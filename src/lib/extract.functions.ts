import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { scanPageForEmails } from "./extract.server";

const input = z.object({ url: z.string().url().max(2000), wantLinks: z.boolean() });

export const scanPage = createServerFn({ method: "POST" })
  .inputValidator((d) => input.parse(d))
  .handler(async ({ data }) => scanPageForEmails(data.url, data.wantLinks));
