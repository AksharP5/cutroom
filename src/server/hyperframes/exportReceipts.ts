import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ExportJobSchema, ExportRangeSchema } from "../../shared/export";
import type { ExportChecks } from "../../shared/export";
import { writeFileAtomically } from "../atomicWrite";
import { isMissing } from "../projects/path";
import { IdentitySchema } from "./renders";

export const EXPORT_RETENTION_MS = 300_000;
const Check = z.object({ file: IdentitySchema, range: ExportRangeSchema });
export type PendingCheck = z.infer<typeof Check>;

const Receipt = z.object({
  expiry: z.number(),
  scans: z.array(Check).default([]),
  job: ExportJobSchema.extend({
    status: z.enum(["complete", "failed", "cancelled"]),
    finishedAt: z.number(),
  }),
});

/** A server update can land between the final export and its agent's next poll. */
export function createExportReceipts(
  dataDir: string,
  queueCheck: (
    scan: PendingCheck,
    finish: (result: ExportChecks) => void,
  ) => void,
) {
  const path = join(dataDir, "recent-exports.json");
  const receipts = new Map<string, z.infer<typeof Receipt>>();
  const write = async () => {
    for (const [id, { expiry, scans }] of receipts)
      if (!scans.length && Date.now() > expiry) receipts.delete(id);
    if (receipts.size)
      await writeFileAtomically(
        path,
        JSON.stringify([...receipts.values()]),
        0o600,
      );
    else
      await unlink(path).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
  };
  let pending = readFile(path, "utf8")
    .then(async (contents) => {
      const saved = Receipt.array().parse(JSON.parse(contents));
      for (const receipt of saved) {
        if (Date.now() > receipt.expiry) continue;
        const { job, scans } = receipt;
        receipts.set(job.jobId, receipt);
        for (const scan of scans) {
          const output = (job.angles ?? [job]).find(
            (result) =>
              result.outputPath === scan.file.path &&
              result.checks?.status === "checking",
          );
          if (!output) continue;
          queueCheck(scan, (checks) => {
            output.checks = checks;
            receipt.scans = receipt.scans.filter((entry) => entry !== scan);
            receipt.expiry = Date.now() + EXPORT_RETENTION_MS;
            save(job, receipt.expiry, receipt.scans);
          });
        }
      }
      if (receipts.size !== saved.length) await write();
    })
    .catch((error: unknown) => {
      if (!isMissing(error))
        console.warn("Could not restore recent exports:", error);
    });
  function save(
    job: z.infer<typeof ExportJobSchema>,
    expiry: number,
    scans?: PendingCheck[],
  ) {
    pending = pending
      .then(async () => {
        receipts.set(job.jobId, Receipt.parse({ job, expiry, scans }));
        await write();
      })
      .catch((error: unknown) =>
        console.warn("Could not save the export receipt:", error),
      );
  }
  return {
    save,
    async find(match: (job: z.infer<typeof ExportJobSchema>) => boolean) {
      await pending;
      // A video's checks can finish after a newer export has already saved.
      let latest: z.infer<typeof Receipt>["job"] | undefined;
      for (const { job, expiry, scans } of receipts.values())
        if (
          (scans.length || Date.now() <= expiry) &&
          match(job) &&
          (!latest || job.startedAt >= latest.startedAt)
        )
          latest = job;
      return latest;
    },
    async close() {
      await pending;
      for (const receipt of receipts.values())
        if (receipt.scans.length)
          receipt.expiry = Date.now() + EXPORT_RETENTION_MS;
      if (
        [...receipts.values()].some(
          ({ expiry, scans }) => scans.length || Date.now() > expiry,
        )
      )
        await write().catch((error: unknown) =>
          console.warn("Could not clear expired export receipts:", error),
        );
    },
  };
}
