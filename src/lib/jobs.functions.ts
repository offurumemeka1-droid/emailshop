import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  advanceForVisitor,
  createJob,
  deleteJob,
  listJobEmails,
  listOwnerEmails,
  listJobs,
  stopJob,
} from "./jobs.server";

// No accounts: each browser holds a private random key, and a run is only shown to the key that started it.
const owner = z.object({ ownerKey: z.string().uuid() });
const ownerAndJob = owner.extend({ jobId: z.string().uuid() });

export const startExtraction = createServerFn({ method: "POST" })
  .inputValidator((d) =>
    owner
      .extend({
        keyword: z.string().trim().min(2).max(80),
        places: z.array(z.string().min(2).max(20)).min(1).max(260),
        perCountry: z.union([
          z.literal(10),
          z.literal(25),
          z.literal(50),
          z.literal(100),
        ]),
        autoVerify: z.boolean(),
      })
      .parse(d),
  )
  .handler(async ({ data }) => createJob(data));

export const getExtractions = createServerFn({ method: "POST" })
  .inputValidator((d) => owner.parse(d))
  .handler(async ({ data }) => listJobs(data.ownerKey));

export const getExtractionEmails = createServerFn({ method: "POST" })
  .inputValidator((d) => ownerAndJob.parse(d))
  .handler(async ({ data }) => listJobEmails(data.ownerKey, data.jobId));

export const getAllExtractedEmails = createServerFn({ method: "POST" })
  .inputValidator((d) => owner.parse(d))
  .handler(async ({ data }) => listOwnerEmails(data.ownerKey));

export const stopExtraction = createServerFn({ method: "POST" })
  .inputValidator((d) => ownerAndJob.parse(d))
  .handler(async ({ data }) => {
    await stopJob(data.ownerKey, data.jobId);
    return { ok: true };
  });

export const deleteExtraction = createServerFn({ method: "POST" })
  .inputValidator((d) => ownerAndJob.parse(d))
  .handler(async ({ data }) => {
    await deleteJob(data.ownerKey, data.jobId);
    return { ok: true };
  });

export const advanceExtractions = createServerFn({ method: "POST" })
  .inputValidator((d) => owner.parse(d))
  .handler(async ({ data }) => advanceForVisitor(data.ownerKey));
