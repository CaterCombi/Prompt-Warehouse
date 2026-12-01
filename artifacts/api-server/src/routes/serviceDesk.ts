import { Router, raw, text } from "express";
import { parse } from "csv-parse/sync";
import { desc, eq, isNotNull, isNull, and, gte, lt, ne, or, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { serviceDeskAssets, serviceDeskIngestionLog, serviceDeskJobCosts, serviceDeskJobs, serviceDeskProcessedFiles, serviceDeskSites, serviceDeskTickets } from "@workspace/db/schema";
import { requireAuth } from "../middlewares/requireAuth.js";
import { completedJobIdentity, date as parseJobLogicDate, importOutstandingCsv, SchedulePreviewConflictError, SchedulePreviewPayloadMismatchError } from "../lib/serviceDeskIngestion.js";
import { parseOutstandingScheduleCsvPreview, safeScheduleCsvImportErrorMessage, safeScheduleCsvLogMessage } from "../lib/serviceDeskScheduleCsv.js";
import { importLegacyServiceDesk } from "../lib/serviceDeskLegacyImport.js";
import { canonicalServiceDeskJobType } from "../lib/serviceDeskJobTypes.js";
import { deriveServiceDeskScheduleHealth, SERVICE_DESK_SCHEDULE_FRESHNESS_HOURS } from "../lib/serviceDeskScheduleHealth.js";
import { previewScheduleChanges, scheduleFingerprint, type ScheduleVisit } from "../lib/serviceDeskSchedulePreview.js";
import { countEngineerJobCostRows, parseAllInJobCostReport, parseEngineerJobCostReport } from "../lib/serviceDeskCostReports.js";
import {
  assessAllJobsReportFreshness,
  validateAllJobsReportMaxAgeDays,
} from "../lib/joblogicAllJobsReportCore.js";
import { prepareManualAllJobsReportObservation } from "../lib/serviceDeskManualAllJobsImportCore.js";
import {
  getJoblogicAllJobsReportAgeSetting,
  saveJoblogicAllJobsReportAgeSetting,
} from "../lib/joblogicAllJobsReportSettings.js";
import { requireManager } from "../middlewares/requireManager.js";

const router = Router();
router.use(requireAuth);

router.get("/monthly-all-jobs-report/settings", requireManager, async (_req, res): Promise<void> => {
  res.json(await getJoblogicAllJobsReportAgeSetting());
});

router.put("/monthly-all-jobs-report/settings", requireManager, async (req, res): Promise<void> => {
  const body = req.body as { maxAgeDays?: unknown } | undefined;
  if (body?.maxAgeDays === undefined) {
    res.status(400).json({ error: "Enter the maximum report age in days." });
    return;
  }

  let maxAgeDays: number;
  try {
    maxAgeDays = validateAllJobsReportMaxAgeDays(body.maxAgeDays);
  } catch (error) {
    res.status(400).json({
      error: error instanceof Error ? error.message : "The report age limit is invalid.",
    });
    return;
  }

  try {
    const user = (req as typeof req & { user: { username: string } }).user;
    res.json(await saveJoblogicAllJobsReportAgeSetting(maxAgeDays, user.username));
  } catch (error) {
    req.log.error({ error }, "Failed to save the monthly Joblogic report age limit");
    res.status(500).json({ error: "Could not save the monthly report age limit." });
  }
});

const textValue = (v: unknown) => typeof v === "string" ? v.trim() || null : null;
const iso = (v: string | null) => {
  if (!v) return null;
  const uk = v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (uk) {
    const d = new Date(`${uk[3]!.length === 2 ? "20" : ""}${uk[3]}-${uk[2]!.padStart(2, "0")}-${uk[1]!.padStart(2, "0")}T${(uk[4] ?? "00").padStart(2, "0")}:${uk[5] ?? "00"}:00Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const normaliseAssetRef = (ref: string) => ref.trim().toLowerCase().replace(/^0+/, "") || ref.trim().toLowerCase();
const parseAssetRefs = (value: string | null) =>
  (value ?? "").split(/[,;]|\s+-|-\s+/).map(normaliseAssetRef).filter(Boolean);
const finiteCost = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function costEstimateResponse(row: typeof serviceDeskJobCosts.$inferSelect) {
  return {
    jobRef: row.jobRef,
    site: row.site,
    postcode: row.postcode,
    jobStatus: row.jobStatus,
    completedAt: row.completedAt?.toISOString() ?? null,
    reportedTotalCost: row.reportedTotalCost == null ? null : Number(row.reportedTotalCost),
    reportedComponents: row.reportedComponents ?? {},
    manualComponents: row.manualComponents ?? {},
    manualNote: row.manualNote,
    importedAt: row.importedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}
async function logOutstandingImportFailure(filename: string, errorMessage: string, status: "error" | "empty" = "error") {
  await db.insert(serviceDeskIngestionLog).values({
    source: "csv_upload",
    status,
    filesFound: 1,
    filesProcessed: 0,
    ticketsImported: 0,
    errorMessage,
    metadata: { kind: "outstanding", filename, rowsImported: 0 },
  });
}
router.get("/cost-estimates", async (_req, res): Promise<void> => {
  const rows = await db.select().from(serviceDeskJobCosts).orderBy(desc(serviceDeskJobCosts.completedAt), desc(serviceDeskJobCosts.jobRef));
  res.json(rows.map(costEstimateResponse));
});

router.post("/cost-estimates/upload", text({ type: ["text/csv", "text/plain"], limit: "25mb" }), async (req, res): Promise<void> => {
  const filename = textValue(req.query.filename) ?? "joblogic-cost-report.csv";
  const reportKind = textValue(req.query.kind);
  const body = typeof req.body === "string" ? req.body : "";
  if (!body.trim()) { res.status(400).json({ error: "The CSV is empty." }); return; }
  if (reportKind !== "all_in_job" && reportKind !== "engineer_cost") {
    res.status(400).json({ error: "Choose an All in Job or Engineer Job Cost report." }); return;
  }
  try {
    const allJobRows = reportKind === "all_in_job" ? parseAllInJobCostReport(body) : null;
    const engineerGroups = reportKind === "engineer_cost" ? parseEngineerJobCostReport(body) : null;
    if (allJobRows && !allJobRows.length || engineerGroups && !engineerGroups.length) {
      res.status(400).json({ error: "The CSV contains no usable job rows." }); return;
    }
    const importedAt = new Date();
    let rowsImported = 0;
    await db.transaction(async tx => {
      if (allJobRows) {
        for (const record of allJobRows) {
          await tx.insert(serviceDeskJobCosts).values({
            jobRef: record.jobRef,
            site: record.site,
            postcode: record.postcode,
            jobStatus: record.jobStatus,
            completedAt: parseJobLogicDate(record.completedAt),
            reportedTotalCost: record.reportedTotalCost == null ? null : String(record.reportedTotalCost),
            latestAllJobsFile: filename,
            importedAt,
          }).onConflictDoUpdate({
            target: serviceDeskJobCosts.jobRef,
            set: {
              site: record.site, postcode: record.postcode,
              jobStatus: record.jobStatus, completedAt: parseJobLogicDate(record.completedAt),
              reportedTotalCost: record.reportedTotalCost == null ? null : String(record.reportedTotalCost),
              latestAllJobsFile: filename, importedAt,
            },
          });
          rowsImported++;
        }
      } else {
        for (const { jobRef, components } of engineerGroups ?? []) {
          await tx.insert(serviceDeskJobCosts).values({
            jobRef, reportedComponents: components, latestCostFile: filename, importedAt,
          }).onConflictDoUpdate({
            target: serviceDeskJobCosts.jobRef,
            set: { reportedComponents: components, latestCostFile: filename, importedAt },
          });
        }
        rowsImported = countEngineerJobCostRows(body);
      }
    });
    const jobsMatched = allJobRows?.length ?? engineerGroups?.length ?? 0;
    res.json({ filename, kind: reportKind, rowsImported, jobsMatched });
  } catch (error) {
    req.log.warn({ error, reportKind, filename }, "Joblogic cost report rejected");
    res.status(400).json({ error: error instanceof Error ? error.message : "The Joblogic cost report could not be imported." });
  }
});

router.put("/cost-estimates/:jobRef", async (req, res): Promise<void> => {
  const rawRef = Array.isArray(req.params.jobRef) ? req.params.jobRef[0] : req.params.jobRef;
  const jobRef = rawRef?.trim();
  const body = req.body as { components?: unknown; note?: unknown } | undefined;
  if (!jobRef || !body?.components || typeof body.components !== "object" || Array.isArray(body.components)) {
    res.status(400).json({ error: "Enter manual cost values for this job." }); return;
  }
  const allowed = ["partsCost", "labourCost", "fuelCost", "travelCost", "ulezCost", "tunnelCost", "otherCost"];
  const components: Record<string, number | null> = {};
  for (const [key, value] of Object.entries(body.components as Record<string, unknown>)) {
    if (!allowed.includes(key) || (value !== null && finiteCost(value) === null)) {
      res.status(400).json({ error: "Costs must be non-negative amounts or blank." }); return;
    }
    components[key] = value === null ? null : finiteCost(value);
  }
  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (note.length > 500) { res.status(400).json({ error: "The note must be 500 characters or fewer." }); return; }
  await db.insert(serviceDeskJobCosts).values({
    jobRef, manualComponents: components, manualNote: note || null, updatedAt: new Date(),
  }).onConflictDoUpdate({
    target: serviceDeskJobCosts.jobRef,
    set: { manualComponents: components, manualNote: note || null, updatedAt: new Date() },
  });
  const [saved] = await db.select().from(serviceDeskJobCosts).where(eq(serviceDeskJobCosts.jobRef, jobRef)).limit(1);
  if (!saved) { res.status(404).json({ error: "Job cost record was not found after saving." }); return; }
  res.json(costEstimateResponse(saved));
});

router.get("/summary", async (req, res) => {
  try {
    const now = new Date();
    const month = typeof req.query.month === "string" ? req.query.month : `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const start = iso(`${month}-01T00:00:00Z`) ?? new Date(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const end = new Date(start); end.setUTCMonth(end.getUTCMonth() + 1);
    const [open, tickets, jobs, allJobs, last, scheduleImports, schedulePolls, processedScheduleFiles, monthlyReportRecords, monthlyReportCheckRecords] = await Promise.all([
      db.select({ count: sql<number>`count(*)` }).from(serviceDeskTickets).where(isNull(serviceDeskTickets.closedAt)),
      db.select({ count: sql<number>`count(*)` }).from(serviceDeskTickets).where(and(gte(serviceDeskTickets.createdAt, start), lt(serviceDeskTickets.createdAt, end))),
      db.select({ count: sql<number>`count(distinct ${serviceDeskJobs.jobRef})` }).from(serviceDeskJobs).where(and(gte(serviceDeskJobs.completedAt, start), lt(serviceDeskJobs.completedAt, end))),
      db.select({ completedAt: serviceDeskJobs.completedAt, scheduledAt: serviceDeskJobs.scheduledAt, ingestedAt: serviceDeskJobs.ingestedAt }).from(serviceDeskJobs).where(sql`${serviceDeskJobs.completedAt} is not null or ${serviceDeskJobs.scheduledAt} is not null`),
      db.select().from(serviceDeskIngestionLog)
        .where(ne(serviceDeskIngestionLog.source, "joblogic_all_jobs"))
        .orderBy(desc(serviceDeskIngestionLog.createdAt))
        .limit(1),
      db.select({
        createdAt: serviceDeskIngestionLog.createdAt,
        status: serviceDeskIngestionLog.status,
        source: serviceDeskIngestionLog.source,
        rowsImported: serviceDeskIngestionLog.ticketsImported,
        errorMessage: serviceDeskIngestionLog.errorMessage,
        metadata: serviceDeskIngestionLog.metadata,
      }).from(serviceDeskIngestionLog)
        .where(and(
          or(
            eq(serviceDeskIngestionLog.source, "csv_upload"),
            eq(serviceDeskIngestionLog.source, "ftps"),
          ),
          sql`${serviceDeskIngestionLog.metadata}->>'kind' = 'outstanding'`,
        ))
        .orderBy(desc(serviceDeskIngestionLog.createdAt))
        .limit(100),
      db.select({
        createdAt: serviceDeskIngestionLog.createdAt,
        status: serviceDeskIngestionLog.status,
        filesFound: serviceDeskIngestionLog.filesFound,
        filesProcessed: serviceDeskIngestionLog.filesProcessed,
      }).from(serviceDeskIngestionLog)
        .where(and(
          eq(serviceDeskIngestionLog.source, "ftps"),
          sql`(${serviceDeskIngestionLog.metadata}->>'kind' = 'ftp_poll' or ${serviceDeskIngestionLog.metadata}->>'kind' is null)`,
        ))
        .orderBy(desc(serviceDeskIngestionLog.createdAt))
        .limit(100),
      db.select({
        createdAt: serviceDeskProcessedFiles.processedAt,
        filename: serviceDeskProcessedFiles.filename,
      }).from(serviceDeskProcessedFiles)
        .where(sql`${serviceDeskProcessedFiles.filename} ~* ${String.raw`^(Outstanding Jobs by Engineer|Engineer[_ ]visits[_ ]Past[_ ]14[_ ]days[_ ]\+[_ ]Future[_ ]Visits)(?:[_ ][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.csv$`}`)
        .orderBy(desc(serviceDeskProcessedFiles.processedAt))
        .limit(100),
      db.select({
        createdAt: serviceDeskIngestionLog.createdAt,
        status: serviceDeskIngestionLog.status,
        metadata: serviceDeskIngestionLog.metadata,
      }).from(serviceDeskIngestionLog)
        .where(and(
          eq(serviceDeskIngestionLog.source, "joblogic_all_jobs"),
          sql`${serviceDeskIngestionLog.metadata}->>'kind' = 'monthly_all_jobs_report'`,
        ))
        .orderBy(desc(serviceDeskIngestionLog.createdAt))
        .limit(12),
      db.select({
        createdAt: serviceDeskIngestionLog.createdAt,
        metadata: serviceDeskIngestionLog.metadata,
      }).from(serviceDeskIngestionLog)
        .where(and(
          eq(serviceDeskIngestionLog.source, "joblogic_all_jobs"),
          sql`${serviceDeskIngestionLog.metadata}->>'kind' = 'monthly_all_jobs_check'`,
        ))
        .orderBy(desc(serviceDeskIngestionLog.createdAt))
        .limit(1),
    ]);
    const days = new Set(allJobs.map(j => j.completedAt).filter(d => d && d >= start && d < end).map(d => d!.toISOString().slice(0, 10)));
    const outstanding = allJobs.filter(j => j.scheduledAt && !j.completedAt).sort((a, b) => b.ingestedAt.getTime() - a.ingestedAt.getTime())[0];
    const loggedSuccessfulFilenames = new Set(scheduleImports
      .filter(row => row.status === "success")
      .map(row => {
        const metadata = row.metadata as { filename?: unknown } | null;
        return typeof metadata?.filename === "string" ? metadata.filename : null;
      })
      .filter((filename): filename is string => filename !== null));
    const legacyScheduleImports = processedScheduleFiles
      .filter(row => !loggedSuccessfulFilenames.has(row.filename))
      .map(row => ({
        createdAt: row.createdAt,
        status: "success",
        source: "ftps",
        rowsImported: null,
        errorMessage: null,
        metadata: { kind: "outstanding", filename: row.filename, legacyImportRecord: true },
      }));
    const allScheduleImports = [...scheduleImports, ...legacyScheduleImports]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, 100);
    const latestScheduleAttempt = allScheduleImports[0];
    const scheduleHealth = deriveServiceDeskScheduleHealth(allScheduleImports, schedulePolls, now);
    const monthlyReportRecord = monthlyReportRecords[0];
    const monthlyAllJobsReportHistory: {
      filename: string | null;
      modifiedAt: string | null;
      ageDays: number | null;
      status: "missing" | "fresh" | "stale";
      source: "joblogic_ftp" | "manual_upload";
    }[] = [];
    for (const record of monthlyReportRecords) {
      const metadata = record.metadata as Record<string, unknown> | null;
      const status = metadata?.status;
      if (status === "missing") {
        monthlyAllJobsReportHistory.push({
          filename: null,
          modifiedAt: null,
          ageDays: null,
          status: "missing",
          source: metadata?.source === "manual_upload" ? "manual_upload" : "joblogic_ftp",
        });
        continue;
      }
      if ((status === "fresh" || status === "stale")
        && typeof metadata?.filename === "string"
        && typeof metadata.sourceModifiedAt === "string"
        && Number.isFinite(Date.parse(metadata.sourceModifiedAt))
        && typeof metadata.ageDays === "number"
        && Number.isFinite(metadata.ageDays)) {
        monthlyAllJobsReportHistory.push({
          filename: metadata.filename,
          modifiedAt: new Date(metadata.sourceModifiedAt).toISOString(),
          ageDays: metadata.ageDays,
          status,
          source: metadata.source === "manual_upload" ? "manual_upload" : "joblogic_ftp",
        });
      }
    }
    const monthlyReportMetadata = monthlyReportRecord?.metadata as Record<string, unknown> | null;
    const recordedReportStatus = monthlyReportMetadata?.status;
    const recordedMaxAgeDays = monthlyReportMetadata?.maxAgeDays;
    const recordedModifiedAt = monthlyReportMetadata?.sourceModifiedAt;
    const recordedFilename = monthlyReportMetadata?.filename;
    const monthlyReportObservedAt = monthlyReportMetadata?.observedAt;
    let monthlyReportStatus: "never" | "missing" | "fresh" | "stale" = "never";
    let monthlyReportSource: "joblogic_ftp" | "manual_upload" | null = null;
    let monthlyReportAgeDays: number | null = null;
    let monthlyReportModifiedAt: string | null = null;
    let monthlyReportFilename: string | null = null;
    let monthlyReportMaxAgeDays: number | null = null;
    let monthlyReportObservedAtIso: string | null = null;
    if (monthlyReportRecord && typeof recordedMaxAgeDays === "number"
      && Number.isFinite(recordedMaxAgeDays) && recordedMaxAgeDays >= 0) {
      monthlyReportMaxAgeDays = recordedMaxAgeDays;
      monthlyReportObservedAtIso = typeof monthlyReportObservedAt === "string"
        && Number.isFinite(Date.parse(monthlyReportObservedAt))
        ? new Date(monthlyReportObservedAt).toISOString()
        : monthlyReportRecord.createdAt.toISOString();
      if (recordedReportStatus === "missing") {
        monthlyReportStatus = "missing";
        monthlyReportSource = monthlyReportMetadata?.source === "manual_upload"
          ? "manual_upload"
          : "joblogic_ftp";
      } else if ((recordedReportStatus === "fresh" || recordedReportStatus === "stale")
        && typeof recordedFilename === "string"
        && typeof recordedModifiedAt === "string"
        && Number.isFinite(Date.parse(recordedModifiedAt))) {
        monthlyReportFilename = recordedFilename;
        monthlyReportModifiedAt = new Date(recordedModifiedAt).toISOString();
        monthlyReportSource = monthlyReportMetadata?.source === "manual_upload"
          ? "manual_upload"
          : "joblogic_ftp";
        const freshness = assessAllJobsReportFreshness(
          new Date(monthlyReportModifiedAt),
          now,
          recordedMaxAgeDays,
        );
        monthlyReportAgeDays = freshness.ageDays;
        monthlyReportStatus = freshness.stale ? "stale" : "fresh";
      }
    }
    const monthlyReportCheckRecord = monthlyReportCheckRecords[0];
    const monthlyReportCheckMetadata = monthlyReportCheckRecord?.metadata as Record<string, unknown> | null;
    const recordedCheckOutcome = monthlyReportCheckMetadata?.outcome;
    const monthlyAllJobsReportCheckStatus = recordedCheckOutcome === "success" || recordedCheckOutcome === "failed"
      ? recordedCheckOutcome
      : "never";
    const recordedCheckAt = monthlyReportCheckMetadata?.checkedAt;
    const monthlyAllJobsReportCheckAt = monthlyReportCheckRecord
      ? typeof recordedCheckAt === "string" && Number.isFinite(Date.parse(recordedCheckAt))
        ? new Date(recordedCheckAt).toISOString()
        : monthlyReportCheckRecord.createdAt.toISOString()
      : null;
    const previousFeedSizes = allScheduleImports
      .filter(row => row.status === "success" && row.rowsImported != null && Number(row.rowsImported) > 0)
      .filter(row => row !== scheduleHealth.latestSuccessfulImport)
      .slice(0, 5)
      .map(row => Number(row.rowsImported))
      .sort((a, b) => a - b);
    const middle = Math.floor(previousFeedSizes.length / 2);
    const medianFeedSize = previousFeedSizes.length === 0
      ? null
      : previousFeedSizes.length % 2 === 0
        ? (previousFeedSizes[middle - 1]! + previousFeedSizes[middle]!) / 2
        : previousFeedSizes[middle]!;
    const minimumTypicalFeedSize = medianFeedSize === null ? 5 : Math.max(1, medianFeedSize / 2);
    const scheduleRowsImported = scheduleHealth.latestSuccessfulImport?.rowsImported == null
      ? null
      : Number(scheduleHealth.latestSuccessfulImport.rowsImported);
    const scheduleImportStatus = !latestScheduleAttempt
      ? "never"
      : latestScheduleAttempt.status === "empty" || (
        latestScheduleAttempt.status === "success"
        && latestScheduleAttempt.rowsImported != null
        && Number(latestScheduleAttempt.rowsImported) === 0
      )
        ? "empty"
        : latestScheduleAttempt.status !== "success"
          ? "error"
          : scheduleRowsImported != null && scheduleRowsImported < minimumTypicalFeedSize
            ? "small"
            : "healthy";
    res.json({
      openTicketsNow: Number(open[0]?.count ?? 0),
      ticketsThisMonth: Number(tickets[0]?.count ?? 0),
      jobsThisMonth: Number(jobs[0]?.count ?? 0),
      activeDaysThisMonth: days.size,
      lastSyncedAt: last[0]?.createdAt?.toISOString() ?? null,
      lastSyncStatus: last[0]?.status === "success" ? "ok" : (last[0]?.status ?? "never"),
      lastSyncError: last[0]?.status === "error" || last[0]?.status === "partial"
        ? "The latest Service Desk integration sync did not complete. Check the connection status and try again."
        : null,
      outstandingJobsLastUpdatedAt: outstanding?.ingestedAt.toISOString() ?? null,
      lastScheduleImportAt: scheduleHealth.lastSuccessfulImportAt?.toISOString() ?? null,
      lastScheduleImportRows: scheduleRowsImported,
      lastScheduleImportSource: scheduleHealth.latestSuccessfulImport?.source ?? null,
      lastScheduleImportStatus: scheduleImportStatus,
      lastScheduleImportError: latestScheduleAttempt?.status === "error"
        ? safeScheduleCsvLogMessage(latestScheduleAttempt.errorMessage, latestScheduleAttempt.metadata)
        : latestScheduleAttempt?.status === "empty"
          ? safeScheduleCsvLogMessage(latestScheduleAttempt.errorMessage, latestScheduleAttempt.metadata)
          : null,
      lastScheduleImportFreshness: scheduleHealth.freshness,
      lastScheduleImportFreshnessWindowHours: SERVICE_DESK_SCHEDULE_FRESHNESS_HOURS,
      lastSchedulePollAt: scheduleHealth.latestPoll
        ? new Date(scheduleHealth.latestPoll.createdAt).toISOString()
        : null,
      lastSchedulePollFoundFiles: scheduleHealth.latestPoll?.filesFound ?? null,
      lastSchedulePollProcessedFiles: scheduleHealth.latestPoll?.filesProcessed ?? null,
      lastSchedulePollStatus: !scheduleHealth.latestPoll
        ? "never"
        : scheduleHealth.latestPoll.status === "success" ? "ok" : "error",
      consecutiveSchedulePollFailures: scheduleHealth.consecutivePollFailures,
      lastSchedulePollFailureAt: scheduleHealth.lastPollFailureAt?.toISOString() ?? null,
      monthlyAllJobsReportStatus: monthlyReportStatus,
      monthlyAllJobsReportSource: monthlyReportSource,
      monthlyAllJobsReportFilename: monthlyReportFilename,
      monthlyAllJobsReportModifiedAt: monthlyReportModifiedAt,
      monthlyAllJobsReportAgeDays: monthlyReportAgeDays,
      monthlyAllJobsReportMaxAgeDays: monthlyReportMaxAgeDays,
      monthlyAllJobsReportObservedAt: monthlyReportObservedAtIso,
      monthlyAllJobsReportCheckStatus,
      monthlyAllJobsReportCheckAt,
      monthlyAllJobsReportHistory,
    });
  } catch (error) { req.log.error({ error }, "Service Desk summary failed"); res.status(500).json({ error: "Failed to load Service Desk summary" }); }
});

router.get("/trends", async (req, res) => {
  const days = Math.min(365, Math.max(1, Number(req.query.days ?? 30) || 30));
  try {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    since.setUTCDate(since.getUTCDate() - days + 1);
    const [ticketRows, jobRows, scheduledRows] = await Promise.all([
      db.select({ date: serviceDeskTickets.createdAt }).from(serviceDeskTickets).where(gte(serviceDeskTickets.createdAt, since)),
      db.select({ date: serviceDeskJobs.completedAt, jobType: serviceDeskJobs.jobType }).from(serviceDeskJobs).where(gte(serviceDeskJobs.completedAt, since)),
      db.select({ date: serviceDeskJobs.scheduledAt, jobType: serviceDeskJobs.jobType }).from(serviceDeskJobs).where(and(isNull(serviceDeskJobs.completedAt), gte(serviceDeskJobs.scheduledAt, since))),
    ]);
    const map = new Map<string, { tickets: number; jobs: number }>();
    for (let i = 0; i < days; i++) {
      const day = new Date(since);
      day.setUTCDate(day.getUTCDate() + i);
      map.set(day.toISOString().slice(0, 10), { tickets: 0, jobs: 0 });
    }
    for (const r of ticketRows) if (r.date) { const d = r.date.toISOString().slice(0, 10); const v = map.get(d) ?? { tickets: 0, jobs: 0 }; v.tickets++; map.set(d, v); }
    for (const r of jobRows) if (r.date) { const d = r.date.toISOString().slice(0, 10); const v = map.get(d) ?? { tickets: 0, jobs: 0 }; v.jobs++; map.set(d, v); }
    const sorted = [...map.entries()].sort();
    const daily = sorted.map(([date, v], i) => { const avg = (n: number) => Math.round(sorted.slice(Math.max(0, i - n + 1), i + 1).reduce((s, [, x]) => s + x.tickets, 0) / Math.min(n, i + 1) * 10) / 10; return { date, ...v, rollingAvg7: avg(7), rollingAvg30: avg(30) }; });
    const months = new Map<string, { tickets: number; jobs: number; jobsByType: Record<string, number> }>();
    for (const r of ticketRows) if (r.date) { const m = r.date.toISOString().slice(0, 7); const v = months.get(m) ?? { tickets: 0, jobs: 0, jobsByType: {} }; v.tickets++; months.set(m, v); }
    for (const r of [...jobRows, ...scheduledRows]) if (r.date) { const m = r.date.toISOString().slice(0, 7); const v = months.get(m) ?? { tickets: 0, jobs: 0, jobsByType: {} }; v.jobs++; const t = canonicalServiceDeskJobType(r.jobType); v.jobsByType[t] = (v.jobsByType[t] ?? 0) + 1; months.set(m, v); }
    res.json({ daily, monthly: [...months.entries()].sort().map(([month, v]) => ({ month, ...v })), period: days });
  } catch (error) { req.log.error({ error }, "Service Desk trends failed"); res.status(500).json({ error: "Failed to load trends" }); }
});

router.get("/top-assets", async (req, res) => {
  try {
    const [assets, jobs, tickets] = await Promise.all([db.select().from(serviceDeskAssets).where(sql`lower(trim(coalesce(${serviceDeskAssets.serviceType}, ''))) = 'rental' or (trim(coalesce(${serviceDeskAssets.serviceType}, '')) = '' and lower(trim(coalesce(${serviceDeskAssets.customer}, ''))) in (select lower(trim(customer)) from service_desk_assets where lower(trim(coalesce(service_type, ''))) = 'rental'))`), db.select().from(serviceDeskJobs), db.select().from(serviceDeskTickets)]);
    const norm = normaliseAssetRef;
    const map = new Map<string, any>();
    for (const a of assets) if (a.assetRef?.trim()) map.set(norm(a.assetRef), { assetId: a.assetRef, assetRef: a.assetRef, ticketCount: 0, jobCount: 0, totalJobCount: 0, lastServiceDate: null, installationDate: null });
    for (const j of jobs) for (const part of parseAssetRefs(j.assetRef)) { const a = map.get(part); if (!a || !j.completedAt) continue; a.totalJobCount++; if (j.completedAt >= new Date(Date.now() - 365 * 86400000)) a.jobCount++; const d = j.completedAt.toISOString(); if (!a.lastServiceDate || d > a.lastServiceDate) a.lastServiceDate = d; const category = canonicalServiceDeskJobType(j.jobType); if ((category === "Rental installation" || category === "Sale installation") && (!a.installationDate || d < a.installationDate)) a.installationDate = d; }
    for (const t of tickets) for (const part of parseAssetRefs(t.assetRef)) { const a = map.get(part); if (a && t.createdAt && t.createdAt >= new Date(Date.now() - 365 * 86400000)) a.ticketCount++; }
    res.json([...map.values()].map(a => ({ ...a, totalCount: a.ticketCount + a.jobCount })).filter(a => a.jobCount > 0).sort((a, b) => b.jobCount - a.jobCount).slice(0, 15));
  } catch (error) { req.log.error({ error }, "Service Desk top assets failed"); res.status(500).json({ error: "Failed to load top assets" }); }
});

router.get("/upcoming-jobs", async (req, res) => {
  try {
    const from = new Date(); from.setHours(0, 0, 0, 0); const to = new Date(from.getTime() + 7 * 86400000);
    const rows = await db.select().from(serviceDeskJobs).where(and(gte(serviceDeskJobs.scheduledAt, from), lt(serviceDeskJobs.scheduledAt, to))).orderBy(serviceDeskJobs.scheduledAt);
    res.json(rows.map(r => ({ jobRef: r.jobRef, jobType: canonicalServiceDeskJobType(r.jobType, r.jobRef), site: r.site, assetRef: r.assetRef, engineer: r.engineer, status: r.status, scheduledDate: r.scheduledAt?.toISOString() })));
  } catch (error) { req.log.error({ error }, "Service Desk upcoming jobs failed"); res.status(500).json({ error: "Failed to load upcoming jobs" }); }
});

router.get("/rental-pins", async (_req, res) => {
  const rows = await db.select({ asset: serviceDeskAssets, siteName: serviceDeskSites.name })
    .from(serviceDeskAssets).leftJoin(serviceDeskSites, eq(serviceDeskAssets.siteId, serviceDeskSites.siteId))
    .where(and(sql`lower(trim(coalesce(${serviceDeskAssets.serviceType}, ''))) = 'rental'`, sql`${serviceDeskAssets.latitude} is not null`, sql`${serviceDeskAssets.longitude} is not null`));
  res.json(rows.map(({ asset: r, siteName }) => ({ assetRef: r.assetRef, description: r.description, customer: r.customer, site: siteName ?? r.siteId, postcode: r.postcode, lat: Number(r.latitude), lng: Number(r.longitude), lastServicedDate: r.lastServicedAt?.toISOString() ?? null, serviceType: r.serviceType })));
});
router.get("/map", async (_req, res) => {
  const rows = await db.select({ asset: serviceDeskAssets, siteName: serviceDeskSites.name })
    .from(serviceDeskAssets).leftJoin(serviceDeskSites, eq(serviceDeskAssets.siteId, serviceDeskSites.siteId))
    .where(and(sql`${serviceDeskAssets.latitude} is not null`, sql`${serviceDeskAssets.longitude} is not null`));
  res.json(rows.map(({ asset: r, siteName }) => ({ assetRef: r.assetRef, description: r.description, customer: r.customer, site: siteName ?? r.siteId, postcode: r.postcode, lat: Number(r.latitude), lng: Number(r.longitude), lastServicedDate: r.lastServicedAt?.toISOString() ?? null, serviceType: r.serviceType })));
});

router.get("/ingestion-log", async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20) || 20));
  const rows = await db.select().from(serviceDeskIngestionLog).orderBy(desc(serviceDeskIngestionLog.createdAt)).limit(limit);
  res.json(rows.map(r => ({
    id: r.id,
    timestamp: r.createdAt.toISOString(),
    source: r.source,
    status: r.status,
    filesFound: r.filesFound,
    filesProcessed: r.filesProcessed,
    ticketsImported: r.ticketsImported,
    errorMessage: r.status === "error" || r.status === "partial"
      ? r.source === "ftps"
        ? "Joblogic FTP polling failed. Check the connection settings and retry."
        : r.source === "csv_upload" && (r.metadata as { kind?: string } | null)?.kind === "outstanding"
          ? safeScheduleCsvLogMessage(r.errorMessage, r.metadata)
          : "The import did not complete. Check the source file and try again."
      : r.status === "empty"
        ? r.source === "csv_upload" && (r.metadata as { kind?: string } | null)?.kind === "outstanding"
          ? safeScheduleCsvLogMessage(r.errorMessage, r.metadata)
          : "No valid active visits were found; the previous schedule was kept."
        : null,
  })));
});

router.get("/dashboard/asset-history", async (req, res) => {
  const assetRef = textValue(req.query.assetRef);
  if (!assetRef) { res.status(400).json({ error: "assetRef is required" }); return; }
  const rows = await db.select().from(serviceDeskJobs).where(sql`${serviceDeskJobs.completedAt} is not null`).orderBy(desc(serviceDeskJobs.completedAt));
  const normalised = normaliseAssetRef(assetRef);
  res.json(rows.filter(r => parseAssetRefs(r.assetRef).includes(normalised)).map(r => ({ jobRef: r.jobRef ?? "", jobType: canonicalServiceDeskJobType(r.jobType), site: r.site, engineer: r.engineer, completionDate: r.completedAt!.toISOString() })));
});

router.post("/import-sqlite", raw({ type: "application/octet-stream", limit: "20mb" }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    res.status(400).json({ error: "Upload an extracted Service Desk .sqlite database file." });
    return;
  }
  try {
    res.json(await importLegacyServiceDesk(req.body));
  } catch (error) {
    req.log.error({ error }, "Service Desk legacy import failed");
    const message = error instanceof Error ? error.message : "";
    if (/^(The file is not|The SQLite database|The database does not)/.test(message)) {
      res.status(400).json({ error: message });
    } else {
      res.status(500).json({ error: "The historical database could not be imported. No partial records were saved." });
    }
  }
});

router.post("/schedule-preview", text({ type: ["text/csv", "text/plain"], limit: "25mb" }), async (req, res) => {
  const filename = textValue(req.query.filename) ?? "schedule.csv";
  const body = typeof req.body === "string" ? req.body : "";
  if (!body.trim()) {
    res.status(400).json({ error: "The schedule CSV is empty; existing bookings were kept." });
    return;
  }
  if (Buffer.byteLength(body, "utf8") > 25 * 1024 * 1024) {
    res.status(413).json({ error: "CSV exceeds the 25MB upload limit" });
    return;
  }
  try {
    const parsed = parseOutstandingScheduleCsvPreview(Buffer.from(body, "utf8"), filename);
    const currentRows = await db.select({
      externalId: serviceDeskJobs.externalId,
      jobRef: serviceDeskJobs.jobRef,
      jobType: serviceDeskJobs.jobType,
      assetRef: serviceDeskJobs.assetRef,
      site: serviceDeskJobs.site,
      engineer: serviceDeskJobs.engineer,
      status: serviceDeskJobs.status,
      scheduledAt: serviceDeskJobs.scheduledAt,
    }).from(serviceDeskJobs).where(and(isNotNull(serviceDeskJobs.scheduledAt), isNull(serviceDeskJobs.completedAt)));
    const currentVisits = currentRows.map(row => ({ ...row, scheduledAt: row.scheduledAt! })) as ScheduleVisit[];
    const changes = previewScheduleChanges(parsed.visits as ScheduleVisit[], currentVisits);
    res.json({
      filename,
      additions: changes.additions.map(visit => ({ ...visit, scheduledAt: visit.scheduledAt.toISOString() })),
      updates: changes.updates.map(change => ({
        before: { ...change.before, scheduledAt: change.before.scheduledAt.toISOString() },
        after: { ...change.after, scheduledAt: change.after.scheduledAt.toISOString() },
      })),
      removals: changes.removals.map(visit => ({ ...visit, scheduledAt: visit.scheduledAt.toISOString() })),
      unchangedCount: changes.unchangedCount,
      invalidRows: parsed.invalidRows,
      currentFingerprint: scheduleFingerprint(currentVisits),
      incomingFingerprint: scheduleFingerprint(parsed.visits as ScheduleVisit[]),
      canConfirm: parsed.invalidRows.length === 0 && parsed.visits.length > 0,
    });
  } catch (error) {
    req.log.warn({ error }, "Service Desk schedule preview rejected");
    res.status(400).json({ error: safeScheduleCsvImportErrorMessage(error) });
  }
});

router.post("/schedule-confirm", text({ type: ["text/csv", "text/plain"], limit: "25mb" }), async (req, res) => {
  const filename = textValue(req.query.filename) ?? "schedule.csv";
  const currentFingerprint = textValue(req.query.currentFingerprint);
  const incomingFingerprint = textValue(req.query.incomingFingerprint);
  const body = typeof req.body === "string" ? req.body : "";
  if (!currentFingerprint || !incomingFingerprint) {
    res.status(400).json({ error: "A schedule preview is required before confirming this replacement." });
    return;
  }
  if (!body.trim()) {
    res.status(400).json({ error: "The schedule CSV is empty; existing bookings were kept." });
    return;
  }
  try {
    const rowsImported = await importOutstandingCsv(
      Buffer.from(body, "utf8"),
      filename,
      new Map(),
      "csv_upload",
      { currentFingerprint, incomingFingerprint },
    );
    res.json({ filename, kind: "outstanding", rowsImported });
  } catch (error) {
    if (error instanceof SchedulePreviewConflictError || error instanceof SchedulePreviewPayloadMismatchError) {
      res.status(409).json({ error: error.message });
      return;
    }
    req.log.warn({ error }, "Service Desk schedule confirmation rejected");
    res.status(400).json({ error: safeScheduleCsvImportErrorMessage(error) });
  }
});

router.post("/upload-csv", text({ type: ["text/csv", "text/plain"], limit: "25mb" }), async (req, res) => {
  const filename = textValue(req.query.filename) ?? "upload.csv";
  const kind = textValue(req.query.kind) ?? "completed";
  const body = typeof req.body === "string" ? req.body : "";
  if (kind !== "completed" && kind !== "outstanding") { res.status(400).json({ error: "CSV kind must be completed or outstanding" }); return; }
  if (!body.trim()) {
    const error = kind === "outstanding"
      ? "The schedule CSV is empty; existing bookings were kept."
      : "A non-empty CSV file is required";
    if (kind === "outstanding") await logOutstandingImportFailure(filename, error, "empty");
    res.status(400).json({ error });
    return;
  }
  if (Buffer.byteLength(body, "utf8") > 25 * 1024 * 1024) { res.status(413).json({ error: "CSV exceeds the 25MB upload limit" }); return; }
  try {
    const records = parse(body, { columns: (headers: string[]) => headers.map(h => h.trim().toLowerCase().replace(/[\s-]+/g, "_")), skip_empty_lines: true, relax_column_count: false, bom: true, trim: true }) as Record<string, string>[];
    const headers = records.length
      ? Object.keys(records[0]!)
      : ((parse(body, { to_line: 1, bom: true, trim: true }) as string[][])[0] ?? [])
        .map(header => header.trim().toLowerCase().replace(/[\s-]+/g, "_"));
    const pick = (names: string[]) => names.find(n => headers.includes(n));
    if (kind === "outstanding") {
      res.status(400).json({ error: "Schedule uploads must be previewed before confirmation." });
      return;
    }
    const jobColumn = pick(["job_number", "job_ref", "job_id", "reference"]);
    const completedColumn = pick(["completeddate", "completion_date", "completed_date", "date_completed"]);
    if (!jobColumn || !completedColumn) { res.status(400).json({ error: "Only JobLogic All Jobs CSV exports are supported" }); return; }
    const valid = records.flatMap(record => {
      const completedAt = parseJobLogicDate(textValue(record[completedColumn]));
      const jobRef = textValue(record[jobColumn]);
      if (!completedAt || !jobRef) return [];
      return [{
        externalId: completedJobIdentity(jobRef, completedAt), jobRef, completedAt,
        jobType: textValue(record.job_type),
        assetRef: textValue(record.job_reference ?? record.asset_ref ?? record.asset_reference ?? record.asset_number ?? record.equipment),
        site: textValue(record.job_site ?? record.site ?? record.customer),
        engineer: textValue(record.last_engineer ?? record.first_engineer ?? record.engineer ?? record.completed_by),
        status: textValue(record.job_status ?? record.status),
        sourceFile: filename,
      }];
    });
    if (!valid.length) { res.status(400).json({ error: "No completed jobs with valid dates and references were found" }); return; }
    const count = await db.transaction(async tx => {
      let inserted = 0;
      for (const row of valid) {
        const result = await tx.insert(serviceDeskJobs).values(row).onConflictDoUpdate({
          target: serviceDeskJobs.externalId,
          set: { jobRef: row.jobRef, jobType: row.jobType, assetRef: row.assetRef, site: row.site, engineer: row.engineer, status: row.status, completedAt: row.completedAt, sourceFile: row.sourceFile, ingestedAt: new Date() },
        }).returning({ id: serviceDeskJobs.id });
        inserted += result.length;
      }
      await tx.insert(serviceDeskIngestionLog).values({ source: "csv_upload", status: "success", filesFound: 1, filesProcessed: 1, ticketsImported: inserted });
      return inserted;
    });
    res.json({ filename, rowsImported: count });
  } catch (error) {
    req.log.warn({ error }, "Historical Service Desk CSV rejected");
    const message = kind === "outstanding"
      ? safeScheduleCsvImportErrorMessage(error)
      : "CSV could not be imported. Check its JobLogic headers, dates and quoting.";
    res.status(400).json({ error: message });
  }
});

router.post(
  "/upload-current-all-jobs",
  requireManager,
  text({ type: ["text/csv", "text/plain"], limit: "25mb" }),
  async (req, res): Promise<void> => {
    const uploadedFilename = textValue(req.query.filename) ?? "";
    const body = typeof req.body === "string" ? req.body : "";
    if (!body.trim()) {
      res.status(400).json({ error: "A non-empty Joblogic All Jobs CSV is required." });
      return;
    }
    if (Buffer.byteLength(body, "utf8") > 25 * 1024 * 1024) {
      res.status(413).json({ error: "CSV exceeds the 25MB upload limit" });
      return;
    }

    try {
      const ageSetting = await getJoblogicAllJobsReportAgeSetting();
      const receivedAt = new Date();
      const prepared = prepareManualAllJobsReportObservation(
        uploadedFilename,
        receivedAt,
        ageSetting.maxAgeDays,
      );
      const records = parse(body, {
        columns: (headers: string[]) => headers.map(h => h.trim().toLowerCase().replace(/[\s-]+/g, "_")),
        skip_empty_lines: true,
        relax_column_count: false,
        bom: true,
        trim: true,
      }) as Record<string, string>[];
      const headers = records.length
        ? Object.keys(records[0]!)
        : ((parse(body, { to_line: 1, bom: true, trim: true }) as string[][])[0] ?? [])
          .map(header => header.trim().toLowerCase().replace(/[\s-]+/g, "_"));
      const pick = (names: string[]) => names.find(name => headers.includes(name));
      const jobColumn = pick(["job_number", "job_ref", "job_id", "reference"]);
      const completedColumn = pick(["completeddate", "completion_date", "completed_date", "date_completed"]);
      if (!jobColumn || !completedColumn) {
        res.status(400).json({ error: "Only Joblogic All Jobs CSV exports are supported." });
        return;
      }
      const rows = records.flatMap(record => {
        const completedAt = parseJobLogicDate(textValue(record[completedColumn]));
        const jobRef = textValue(record[jobColumn]);
        if (!completedAt || !jobRef) return [];
        return [{
          externalId: completedJobIdentity(jobRef, completedAt),
          jobRef,
          completedAt,
          jobType: textValue(record.job_type),
          assetRef: textValue(record.job_reference ?? record.asset_ref ?? record.asset_reference ?? record.asset_number ?? record.equipment),
          site: textValue(record.job_site ?? record.site ?? record.customer),
          engineer: textValue(record.last_engineer ?? record.first_engineer ?? record.engineer ?? record.completed_by),
          status: textValue(record.job_status ?? record.status),
          sourceFile: prepared.filename,
        }];
      });
      if (!rows.length) {
        res.status(400).json({ error: "No completed jobs with valid dates and references were found." });
        return;
      }

      const rowsImported = await db.transaction(async tx => {
        let imported = 0;
        for (const row of rows) {
          const result = await tx.insert(serviceDeskJobs).values(row).onConflictDoUpdate({
            target: serviceDeskJobs.externalId,
            set: {
              jobRef: row.jobRef,
              jobType: row.jobType,
              assetRef: row.assetRef,
              site: row.site,
              engineer: row.engineer,
              status: row.status,
              completedAt: row.completedAt,
              sourceFile: row.sourceFile,
              ingestedAt: receivedAt,
            },
          }).returning({ id: serviceDeskJobs.id });
          imported += result.length;
        }
        await tx.insert(serviceDeskIngestionLog).values({
          source: "joblogic_all_jobs",
          status: prepared.observation.status,
          filesFound: 1,
          filesProcessed: 1,
          ticketsImported: imported,
          metadata: {
            kind: "monthly_all_jobs_report",
            source: prepared.source,
            uploadedFilename: prepared.uploadedFilename,
            ...prepared.observation,
          },
          createdAt: receivedAt,
        });
        return imported;
      });

      res.json({
        filename: prepared.filename,
        rowsImported,
        monthlyAllJobsReportStatus: prepared.observation.status,
        receivedAt: prepared.receivedAt,
      });
    } catch (error) {
      req.log.warn({ errorType: error instanceof Error ? error.name : "UnknownError" }, "Manual Joblogic All Jobs upload rejected");
      const message = error instanceof Error && /Joblogic All Jobs CSV/.test(error.message)
        ? error.message
        : "CSV could not be imported. Check its Joblogic headers, dates and quoting.";
      res.status(400).json({ error: message });
    }
  },
);

export default router;