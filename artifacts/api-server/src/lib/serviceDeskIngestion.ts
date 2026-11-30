import { Client } from "basic-ftp";
import { parse } from "csv-parse/sync";
import { Writable } from "node:stream";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { serviceDeskAssets, serviceDeskIngestionLog, serviceDeskJobs, serviceDeskProcessedFiles, serviceDeskTickets } from "@workspace/db/schema";
import { logger } from "./logger.js";
import { createNonOverlappingRunner } from "./serviceDeskSchedulerCore.js";
import {
  classifyFtpReportContent,
  isScheduleFtpFileFresh,
  serviceDeskFtpContentSha256,
  serviceDeskFtpFilePath,
  serviceDeskFtpReportFamily,
  type FtpReportContentState,
} from "./serviceDeskFtpReports.js";
import { SERVICE_DESK_SCHEDULE_FRESHNESS_MS } from "./serviceDeskScheduleHealth.js";
import {
  date,
  isNoActiveScheduleVisitsError,
  parseOutstandingScheduleCsv,
  safeScheduleCsvImportErrorMessage,
  ScheduleCsvImportError,
} from "./serviceDeskScheduleCsv.js";
import { scheduleFingerprint, type ScheduleVisit } from "./serviceDeskSchedulePreview.js";

export { date } from "./serviceDeskScheduleCsv.js";

export const ASSET_PROPERTY_CANDIDATES = ["catercombi_asset_number", "asset_number", "caterdirect_asset_number__if_available_", "machine_details__model_number_"];
const runWithIngestionLock = createNonOverlappingRunner();

function ftpCredentialsReady(): boolean {
  return Boolean(process.env.FTP_HOST && process.env.FTP_USER && process.env.FTP_PASSWORD);
}

export async function runServiceDeskSync() {
  const result = await runWithIngestionLock(async () => {
    const [hubspot, ftps] = await Promise.all([
      ingestHubSpot(),
      ftpCredentialsReady()
        ? ingestFtps()
        : Promise.resolve({ filesFound: 0, filesProcessed: 0, error: null, skipped: true }),
    ]);
    return { hubspot, ftps };
  });
  return result.locked ? result : { locked: false as const, ...result.value };
}

export async function runServiceDeskFtpSync() {
  const result = await runWithIngestionLock(async () => {
    if (!ftpCredentialsReady()) {
      return { filesFound: 0, filesProcessed: 0, error: "FTP credentials are not configured", skipped: true as const };
    }
    return ingestFtps();
  });
  return result.locked ? result : { locked: false as const, ftps: result.value };
}

export async function runServiceDeskHubSpotSync() {
  const result = await runWithIngestionLock(() => ingestHubSpot());
  return result.locked ? result : { locked: false as const, hubspot: result.value };
}
const val = (r: Record<string, string>, keys: string[]) => { for (const k of keys) if (r[k]?.trim()) return r[k].trim(); return null; };
export const completedJobIdentity = (ref: string, completed: Date) =>
  `joblogic:completed:${ref.trim().toLowerCase()}:${completed.toISOString()}`;
const rows = (content: Buffer) => parse(content, { columns: (h: string[]) => h.map(x => x.toLowerCase().replace(/[\s-]+/g, "_").trim()), skip_empty_lines: true, relax_column_count: true, trim: true, bom: true }) as Record<string, string>[];
const kind = (r: Record<string, string>) => { const h = Object.keys(r); if (h.includes("asset_autoinc") && h.includes("site_id") && h.includes("service_type")) return "rental_assets"; if (h.some(x => x.includes("visit_startdate") || x === "visit_start" || x.includes("appointment_date"))) return "outstanding"; if (h.some(x => x.includes("job_type") || x.includes("completion"))) return "jobs"; if (h.includes("asset_id") && h.some(x => x.includes("postcode"))) return "asset_addresses"; if (h.some(x => ["asset_id", "asset_ref", "asset_reference"].includes(x))) return "assets"; return "unknown"; };
const jobRefKey = (ref: string) => ref.trim().toLowerCase().replace(/\s+/g, " ");
export function buildJobTypeLookup(content: Buffer): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const record of rows(content)) {
    const ref = val(record, ["job_number", "job_ref", "job_id", "reference", "id"]);
    const jobType = val(record, ["job_type"]);
    if (ref && jobType) lookup.set(jobRefKey(ref), jobType);
  }
  return lookup;
}

export class SchedulePreviewConflictError extends Error {
  constructor() {
    super("The current schedule changed after this preview. Preview the CSV again before confirming.");
    this.name = "SchedulePreviewConflictError";
  }
}

export class SchedulePreviewPayloadMismatchError extends Error {
  constructor() {
    super("The uploaded CSV no longer matches the preview. Preview the CSV again before confirming.");
    this.name = "SchedulePreviewPayloadMismatchError";
  }
}

export async function importOutstandingCsv(
  content: Buffer,
  filename: string,
  jobTypesByRef: ReadonlyMap<string, string> = new Map(),
  source: "csv_upload" | "ftps" = "csv_upload",
  expectedPreview?: { currentFingerprint: string; incomingFingerprint: string },
  contentSha256?: string,
): Promise<number> {
  try {
  const scheduledJobs = parseOutstandingScheduleCsv(content, filename, jobTypesByRef);
  return await db.transaction(async tx => {
    // Serialize snapshot replacements so a simultaneous FTP poll cannot slip
    // between the preview freshness check and the atomic delete/insert.
    await tx.execute(sql`select pg_advisory_xact_lock(4400440044)`);
    const currentRows = await tx.select({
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
    if (expectedPreview) {
      if (scheduleFingerprint(currentVisits) !== expectedPreview.currentFingerprint) {
        throw new SchedulePreviewConflictError();
      }
      if (scheduleFingerprint(scheduledJobs as ScheduleVisit[]) !== expectedPreview.incomingFingerprint) {
        throw new SchedulePreviewPayloadMismatchError();
      }
    }
    await tx.delete(serviceDeskJobs).where(and(isNotNull(serviceDeskJobs.scheduledAt), isNull(serviceDeskJobs.completedAt)));
    for (const job of scheduledJobs) {
      await tx.insert(serviceDeskJobs).values(job).onConflictDoUpdate({
        target: serviceDeskJobs.externalId,
        set: { jobType: job.jobType, assetRef: job.assetRef, site: job.site, engineer: job.engineer,
          status: job.status, scheduledAt: job.scheduledAt, sourceFile: filename, ingestedAt: new Date() },
      });
    }
    await tx.insert(serviceDeskIngestionLog).values({
      source,
      status: "success",
      filesFound: 1,
      filesProcessed: 1,
      ticketsImported: scheduledJobs.length,
      metadata: {
        kind: "outstanding",
        filename,
        rowsImported: scheduledJobs.length,
        ...(source === "ftps" && contentSha256 ? { contentSha256 } : {}),
      },
    });
    return scheduledJobs.length;
  });
  } catch (error) {
    if (error instanceof SchedulePreviewConflictError || error instanceof SchedulePreviewPayloadMismatchError) {
      throw error;
    }
    const message = error instanceof ScheduleCsvImportError
      ? error.message
      : safeScheduleCsvImportErrorMessage(error);
    await db.insert(serviceDeskIngestionLog).values({
      source,
      status: content.length === 0 || isNoActiveScheduleVisitsError(error) ? "empty" : "error",
      filesFound: 1,
      filesProcessed: 0,
      ticketsImported: 0,
      errorMessage: message,
      metadata: {
        kind: "outstanding",
        filename,
        rowsImported: 0,
        ...(error instanceof ScheduleCsvImportError && error.issueRows
          ? { issueRows: error.issueRows }
          : {}),
      },
    });
    throw error;
  }
}

export async function ingestHubSpot() {
  const token = process.env.HUBSPOT_TOKEN;
  if (!token) return { count: 0, error: "HUBSPOT_TOKEN environment variable is not set", matchedAssetProperties: {} as Record<string, number> };
  let after: string | undefined; let count = 0; const matched: Record<string, number> = {};
  try {
    const since = new Date(); since.setMonth(since.getMonth() - 3);
    do {
      const body: Record<string, unknown> = { limit: 100, after, properties: ["subject", "createdate", "closed_date", "hs_pipeline", "hs_pipeline_stage", "source_type", ...ASSET_PROPERTY_CANDIDATES], filterGroups: [{ filters: [{ propertyName: "createdate", operator: "GTE", value: String(since.getTime()) }] }] };
      if (!after) delete body.after;
      const response = await fetch("https://api.hubapi.com/crm/v3/objects/tickets/search", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json() as { results?: Array<{ id: string; properties: Record<string, string | null> }>; paging?: { next?: { after: string } }; message?: string };
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${payload.message ?? "HubSpot request failed"}`);
      for (const ticket of payload.results ?? []) {
        const p = ticket.properties; let assetRef: string | null = null; let matchedProp: string | null = null;
        for (const key of ASSET_PROPERTY_CANDIDATES) if (p[key]?.trim()) { assetRef = p[key]!.trim(); matchedProp = key; break; }
        if (!assetRef && p.source_type === "FORM" && p.subject) { assetRef = p.subject.trim(); matchedProp = "subject(form)"; }
        if (matchedProp) matched[matchedProp] = (matched[matchedProp] ?? 0) + 1;
        await db.insert(serviceDeskTickets).values({ externalId: ticket.id, subject: p.subject, pipeline: p.hs_pipeline, pipelineStage: p.hs_pipeline_stage, assetRef, createdAt: date(p.createdate), closedAt: date(p.closed_date), properties: p }).onConflictDoUpdate({ target: serviceDeskTickets.externalId, set: { subject: p.subject, pipeline: p.hs_pipeline, pipelineStage: p.hs_pipeline_stage, assetRef, createdAt: date(p.createdate), closedAt: date(p.closed_date), properties: p, ingestedAt: new Date() } });
        count++;
      }
      after = payload.paging?.next?.after;
    } while (after);
    await db.insert(serviceDeskIngestionLog).values({ source: "hubspot", status: "success", ticketsImported: count, filesFound: null, filesProcessed: null });
    return { count, error: null, matchedAssetProperties: matched };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error); logger.error({ error: message }, "HubSpot ingestion failed");
    await db.insert(serviceDeskIngestionLog).values({ source: "hubspot", status: "error", ticketsImported: count, errorMessage: message });
    return { count, error: message, matchedAssetProperties: matched };
  }
}

async function importCsv(
  content: Buffer,
  filename: string,
  type: string,
  jobTypesByRef?: ReadonlyMap<string, string>,
  contentSha256?: string,
) {
  if (type === "outstanding") return importOutstandingCsv(content, filename, jobTypesByRef, "ftps", undefined, contentSha256);
  const input = rows(content);
  // Outstanding exports are snapshots. Replacement is performed in one DB
  // transaction after parsing has succeeded, so a bad file cannot erase the
  // current schedule.
  const run = async (connection: any) => {
    let imported = 0;
  for (const r of input) {
    const ref = val(r, ["id", "job_number", "job_ref", "job_id", "reference"]); const asset = val(r, ["job_reference", "asset_ref", "job_reference_number", "equipment", "asset_number"]) ?? (val(r, ["job_description", "description"])?.match(/^(\d+)\s*[-–]/)?.[1] ?? null);
    const scheduled = date(val(r, ["visit_startdate", "appointment_date", "appointment", "planned_date"])); const completed = date(val(r, ["completeddate", "completion_date", "completed_date", "date_completed", "date"]));
    if (type === "jobs" && !completed || type === "outstanding" && !scheduled) continue;
    if (type === "jobs" || type === "outstanding") {
      // JobLogic job reference is stable across exports. Filename is metadata,
      // never part of identity (otherwise every weekly export duplicates jobs).
      const externalId = type === "outstanding"
        ? `joblogic:scheduled:${String(ref ?? asset ?? "unknown").trim().toLowerCase()}:${scheduled!.toISOString()}`
        : completedJobIdentity(String(ref ?? asset ?? "unknown"), completed!);
      await connection.insert(serviceDeskJobs).values({
        externalId,
        jobRef: ref,
        jobType: val(r, ["job_type"]),
        assetRef: asset,
        site: val(r, ["job_site", "customer", "site", "location"]),
        engineer: val(r, ["last_engineer", "first_engineer", "engineer", "completed_by"]),
        status: val(r, ["job_status", "status"]),
        scheduledAt: scheduled,
        completedAt: completed,
        sourceFile: filename,
      }).onConflictDoUpdate({
        target: serviceDeskJobs.externalId,
        set: {
          jobType: val(r, ["job_type"]),
          assetRef: asset,
          site: val(r, ["job_site", "customer", "site", "location"]),
          engineer: val(r, ["last_engineer", "first_engineer", "engineer", "completed_by"]),
          status: val(r, ["job_status", "status"]),
          scheduledAt: scheduled,
          completedAt: completed,
          sourceFile: filename,
          ingestedAt: new Date(),
        },
      });
      imported++;
    } else if (["assets", "rental_assets", "asset_addresses"].includes(type)) {
      const assetRef = val(r, ["number", "asset_number", "asset_ref", "asset_reference", "asset_autoinc"]) ?? val(r, ["description"])?.match(/^(\d+)\s*[-–]/)?.[1]; if (!assetRef) continue;
      await connection.insert(serviceDeskAssets).values({ externalId: val(r, ["asset_id", "asset_autoinc"]), assetRef, serviceCount: Number(val(r, ["service_count"]) ?? 0) || null, lastServicedAt: date(val(r, ["last_serviced", "last_serviced_date"])), serviceType: val(r, ["service_type"]), siteId: val(r, ["site_id"]), description: val(r, ["description"]), customer: val(r, ["customer", "site"]), postcode: val(r, ["postcode", "post_code"]), latitude: val(r, ["latitude", "lat"]), longitude: val(r, ["longitude", "lng"]), sourceFile: filename }).onConflictDoUpdate({ target: serviceDeskAssets.externalId, set: { assetRef: sql`coalesce(excluded.asset_ref, ${serviceDeskAssets.assetRef})`, serviceType: sql`coalesce(excluded.service_type, ${serviceDeskAssets.serviceType})`, siteId: sql`coalesce(excluded.site_id, ${serviceDeskAssets.siteId})`, description: sql`coalesce(excluded.description, ${serviceDeskAssets.description})`, customer: sql`coalesce(excluded.customer, ${serviceDeskAssets.customer})`, postcode: sql`coalesce(excluded.postcode, ${serviceDeskAssets.postcode})`, latitude: sql`coalesce(excluded.latitude, ${serviceDeskAssets.latitude})`, longitude: sql`coalesce(excluded.longitude, ${serviceDeskAssets.longitude})`, ingestedAt: new Date() } });
      imported++;
    }
  }
  return imported;
  };
  // Keep snapshot deletion and replacement atomic. Do not extract the method:
  // Drizzle binds transaction internals to the database instance.
  return run(db);
}

async function downloadCsvFile(client: Client, filename: string, directory: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const stream = new Writable({ write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); } });
  await client.downloadTo(stream, serviceDeskFtpFilePath(directory, filename));
  return Buffer.concat(chunks);
}

async function getProcessedFile(filename: string) {
  const found = await db.select({
    contentSha256: serviceDeskProcessedFiles.contentSha256,
    processedAt: serviceDeskProcessedFiles.processedAt,
  }).from(serviceDeskProcessedFiles)
    .where(eq(serviceDeskProcessedFiles.filename, filename))
    .limit(1);
  return found[0] ?? null;
}

async function saveProcessedFile(filename: string, contentSha256: string) {
  await db.insert(serviceDeskProcessedFiles).values({ filename, contentSha256 }).onConflictDoUpdate({
    target: serviceDeskProcessedFiles.filename,
    set: { contentSha256, processedAt: new Date() },
  });
}

async function saveLegacyProcessedFileHash(filename: string, contentSha256: string) {
  await db.update(serviceDeskProcessedFiles)
    .set({ contentSha256 })
    .where(eq(serviceDeskProcessedFiles.filename, filename));
}

export async function ingestFtps() {
  const host = process.env.FTP_HOST, user = process.env.FTP_USER, password = process.env.FTP_PASSWORD;
  if (!host || !user || !password) return { filesFound: 0, filesProcessed: 0, error: "FTP credentials not configured (FTP_HOST, FTP_USER, FTP_PASSWORD required)" };
  const ftpDirectory = process.env.SERVICE_DESK_FTP_DIRECTORY?.trim() || "/";
  const client = new Client(); let filesProcessed = 0; let error: string | null = null;
  try {
    const plaintext = process.env.FTP_ALLOW_PLAINTEXT === "true";
    if (plaintext) logger.warn("Service Desk FTP is using plaintext; credentials and job reports are not encrypted in transit");
    await client.access({
      host, port: Number(process.env.FTP_PORT ?? 21), user, password,
      secure: !plaintext, ...(plaintext ? {} : { secureOptions: { rejectUnauthorized: true } }),
    });
    const files = (await client.list(ftpDirectory)).filter(f => f.type === 1 && f.name.toLowerCase().endsWith(".csv"));
    // JobLogic archives each export under a UUID-suffixed name. Import only
    // the newest report in each family, not weeks of superseded copies.
    const newest = new Map<string, (typeof files)[number]>();
    const familyFileCounts = new Map<string, number>();
    let unclassifiedCsvFiles = 0;
    for (const file of files) {
      const family = serviceDeskFtpReportFamily(file.name);
      if (!family) {
        unclassifiedCsvFiles++;
        continue;
      }
      familyFileCounts.set(family, (familyFileCounts.get(family) ?? 0) + 1);
      const previous = newest.get(family);
      if (!previous || (file.modifiedAt?.getTime() ?? 0) > (previous.modifiedAt?.getTime() ?? 0)) newest.set(family, file);
    }
    const inventoryCheckedAt = new Date();
    logger.info({
      totalCsvFiles: files.length,
      unclassifiedCsvFiles,
      reportFamilies: [...newest.entries()].map(([family, file]) => ({
        family,
        filesFound: familyFileCounts.get(family) ?? 0,
        newestAgeMinutes: file.modifiedAt
          ? Math.round((inventoryCheckedAt.getTime() - file.modifiedAt.getTime()) / 60_000)
          : null,
        ...(family === "outstanding jobs by engineer"
          ? {
              scheduleFresh: isScheduleFtpFileFresh(
                file.modifiedAt,
                inventoryCheckedAt,
                SERVICE_DESK_SCHEDULE_FRESHNESS_MS,
              ),
            }
          : {}),
      })),
    }, "Joblogic FTP report-family inventory");
    const latestEngineerFile = newest.get("outstanding jobs by engineer");
    const latestEngineer = latestEngineerFile?.name;
    const latestAllJobsFile = newest.get("all jobs");
    const latestAllJobs = latestAllJobsFile?.name;
    const contents = new Map<string, Buffer>();
    const inspections = new Map<string, {
      content: Buffer;
      contentSha256: string;
      state: FtpReportContentState;
    }>();
    const readCsvFile = async (filename: string) => {
      const cached = contents.get(filename);
      if (cached) return cached;
      const content = await downloadCsvFile(client, filename, ftpDirectory);
      contents.set(filename, content);
      return content;
    };
    const inspectFtpFile = async (file: (typeof files)[number]) => {
      const cached = inspections.get(file.name);
      if (cached) return cached;
      const content = await readCsvFile(file.name);
      const contentSha256 = serviceDeskFtpContentSha256(content);
      const processed = await getProcessedFile(file.name);
      const state = classifyFtpReportContent(processed, contentSha256, file.modifiedAt);
      if (state === "legacy-unchanged") {
        await saveLegacyProcessedFileHash(file.name, contentSha256);
      }
      const inspection = { content, contentSha256, state };
      inspections.set(file.name, inspection);
      return inspection;
    };
    const processedFileNames = new Set(
      (await db.select({ filename: serviceDeskProcessedFiles.filename }).from(serviceDeskProcessedFiles))
        .map(row => row.filename),
    );
    let refreshEngineerSchedule = false;
    let jobTypesByRef = new Map<string, string>();
    if (latestEngineer) {
      // A basic-ftp client permits only one active transfer at a time.
      const engineerFileState = await inspectFtpFile(latestEngineerFile!);
      const allJobsFileState = latestAllJobsFile
        ? await inspectFtpFile(latestAllJobsFile)
        : null;
      const legacyScheduleTypes = await db.select({ id: serviceDeskJobs.id }).from(serviceDeskJobs)
        .where(and(
          isNotNull(serviceDeskJobs.scheduledAt),
          isNull(serviceDeskJobs.completedAt),
          sql`(position(chr(10) in coalesce(${serviceDeskJobs.jobType}, '')) > 0 or position(chr(13) in coalesce(${serviceDeskJobs.jobType}, '')) > 0)`,
        ))
        .limit(1);
      const needsLegacyTypeCorrection = legacyScheduleTypes.length > 0;
      const scheduleFileIsFresh = isScheduleFtpFileFresh(
        latestEngineerFile?.modifiedAt,
        new Date(),
        SERVICE_DESK_SCHEDULE_FRESHNESS_MS,
      );
      const scheduleContentChanged = engineerFileState.state === "new" || engineerFileState.state === "changed";
      const allJobsContentChanged = allJobsFileState?.state === "new" || allJobsFileState?.state === "changed";
      refreshEngineerSchedule = scheduleFileIsFresh && (
        scheduleContentChanged || (!!latestAllJobs && (allJobsContentChanged || needsLegacyTypeCorrection))
      );
      if (!scheduleFileIsFresh) {
        logger.warn("Skipped a stale Joblogic schedule file; the existing schedule was kept");
      }
      if (needsLegacyTypeCorrection && !latestAllJobs) {
        logger.warn("Stored schedule rows contain description text as Job Type, but no All Jobs export is available to correct them");
      }
      if (refreshEngineerSchedule && latestAllJobs) {
        const allJobsContent = allJobsFileState!.content;
        jobTypesByRef = buildJobTypeLookup(allJobsContent);
        if (jobTypesByRef.size === 0) {
          logger.warn("All Jobs export had no Job Type values for the outstanding-job lookup");
        }
      }
    }
    for (const file of files) {
      const family = serviceDeskFtpReportFamily(file.name);
      if (family && newest.get(family)?.name !== file.name) continue;
      if (!family && file.name.toLowerCase().startsWith("outstanding jobs by engineer")) {
        logger.warn("Skipped an FTP schedule report with an unsupported filename");
        continue;
      }
      if (!family && processedFileNames.has(file.name)) continue;
      if (family === "outstanding jobs logged today or before" && latestEngineer) continue;
      const refreshThisEngineerSchedule = file.name === latestEngineer && refreshEngineerSchedule;
      if (file.name === latestEngineer && !isScheduleFtpFileFresh(
        file.modifiedAt,
        new Date(),
        SERVICE_DESK_SCHEDULE_FRESHNESS_MS,
      )) continue;
      const fileState = await inspectFtpFile(file);
      if ((fileState.state === "unchanged" || fileState.state === "legacy-unchanged") && !refreshThisEngineerSchedule) continue;

      const parsed = rows(fileState.content);
      const first = parsed[0] ?? Object.fromEntries(
        ((parse(fileState.content, { to_line: 1, bom: true, trim: true }) as string[][])[0] ?? [])
          .map(header => [header.toLowerCase().replace(/[\s-]+/g, "_").trim(), ""]),
      );
      const detectedType = kind(first);
      const isOutstandingReport = family === "outstanding jobs by engineer"
        || family === "outstanding jobs logged today or before";
      const type = detectedType === "unknown" && isOutstandingReport ? "outstanding" : detectedType;
      if (type === "unknown") {
        logger.warn({ reportFamily: family ?? "unsupported" }, "Skipping unknown FTP CSV type");
        continue;
      }
      if (type === "outstanding" && !isOutstandingReport) {
        logger.warn("Skipped an FTP schedule report with an unsupported filename");
        continue;
      }

      const imported = await importCsv(
        fileState.content,
        file.name,
        type,
        refreshThisEngineerSchedule ? jobTypesByRef : undefined,
        type === "outstanding" ? fileState.contentSha256 : undefined,
      );
      await saveProcessedFile(file.name, fileState.contentSha256);
      processedFileNames.add(file.name);
      filesProcessed++;
      logger.info({ reportFamily: family ?? type, imported }, "FTP report imported");
    }
    // Enrich imported postcodes through the public bulk geocoder when source
    // exports do not contain coordinates. This is best-effort and never blocks
    // successful CSV persistence.
    const pending = await db.select({ postcode: serviceDeskAssets.postcode }).from(serviceDeskAssets).where(and(sql`${serviceDeskAssets.postcode} is not null`, isNull(serviceDeskAssets.latitude))).limit(100);
    if (pending.length) {
      try {
        const response = await fetch("https://api.postcodes.io/postcodes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ postcodes: pending.map(p => p.postcode) }) });
        const payload = await response.json() as { result?: Array<{ query: string; result: { latitude: number; longitude: number } | null }> };
        for (const item of payload.result ?? []) if (item.result) await db.update(serviceDeskAssets).set({ latitude: String(item.result.latitude), longitude: String(item.result.longitude) }).where(eq(serviceDeskAssets.postcode, item.query));
      } catch (geocodeError) { logger.warn({ error: geocodeError }, "Postcode enrichment failed"); }
    }
    await db.insert(serviceDeskIngestionLog).values({
      source: "ftps",
      status: error ? "partial" : "success",
      filesFound: files.length,
      filesProcessed,
      errorMessage: error,
      metadata: { kind: "ftp_poll" },
    });
    return { filesFound: files.length, filesProcessed, error };
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    logger.error({ error }, "FTPS ingestion failed");
    await db.insert(serviceDeskIngestionLog).values({
      source: "ftps",
      status: "error",
      filesProcessed,
      errorMessage: error,
      metadata: { kind: "ftp_poll" },
    });
    return { filesFound: 0, filesProcessed, error };
  } finally { client.close(); }
}