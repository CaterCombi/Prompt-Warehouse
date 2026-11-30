import { parse } from "csv-parse/sync";

const GENERIC_SCHEDULE_IMPORT_ERROR =
  "The schedule CSV could not be imported. Check its format, headers and quoting; existing bookings were kept.";

export type ScheduleCsvImportErrorCode =
  | "missing_job_id_column"
  | "missing_schedule_date_column"
  | "missing_job_ids"
  | "invalid_schedule_dates"
  | "missing_job_ids_and_invalid_dates"
  | "no_active_visits";

export type ScheduleCsvIssueRows = {
  missingJobIdRows: number[];
  invalidScheduleDateRows: number[];
};

export type ScheduleCsvPreviewInvalidRow = {
  csvRowNumber: number;
  jobRef: string | null;
  scheduledValue: string | null;
  issues: Array<"missing_job_id" | "invalid_schedule_date">;
};

const SCHEDULE_IMPORT_ERROR_MESSAGES: Record<ScheduleCsvImportErrorCode, string> = {
  missing_job_id_column:
    "The schedule CSV is missing a job ID column. Include ID, Job Number, Job Ref, Job ID or Reference; existing bookings were kept.",
  missing_schedule_date_column:
    "The schedule CSV is missing an appointment or visit start date column. Include Appointment Date, Visit StartDate, Appointment or Planned Date; existing bookings were kept.",
  missing_job_ids:
    "One or more active visits are missing a job ID. Add a job ID to each active visit; existing bookings were kept.",
  invalid_schedule_dates:
    "One or more active visits have a missing or invalid appointment date. Check the appointment or visit start date values; existing bookings were kept.",
  missing_job_ids_and_invalid_dates:
    "One or more active visits are missing a job ID, and one or more have a missing or invalid appointment date. Correct both fields; existing bookings were kept.",
  no_active_visits:
    "No valid active visits were found; existing bookings were kept.",
};

const LEGACY_SCHEDULE_IMPORT_MESSAGES: Record<string, string> = {
  "The schedule CSV needs a job ID.":
    SCHEDULE_IMPORT_ERROR_MESSAGES.missing_job_id_column,
  "The schedule CSV needs a job ID and appointment or visit start date.":
    "The schedule CSV is missing a job ID and appointment or visit start date column; existing bookings were kept.",
  "The schedule CSV has no active visits with valid dates; existing bookings were kept.":
    SCHEDULE_IMPORT_ERROR_MESSAGES.no_active_visits,
  "The schedule CSV is empty.":
    "The schedule CSV is empty; existing bookings were kept.",
};

export class ScheduleCsvImportError extends Error {
  readonly code: ScheduleCsvImportErrorCode;
  readonly issueRows: ScheduleCsvIssueRows | null;

  constructor(code: ScheduleCsvImportErrorCode, issueRows: ScheduleCsvIssueRows | null = null) {
    super(SCHEDULE_IMPORT_ERROR_MESSAGES[code]);
    this.name = "ScheduleCsvImportError";
    this.code = code;
    this.issueRows = issueRows;
  }
}

const normalizeRows = (rows: unknown): number[] | null => {
  if (!Array.isArray(rows) || !rows.every(row => Number.isSafeInteger(row) && row > 0)) return null;
  return [...new Set(rows as number[])].sort((a, b) => a - b);
};

function issueRowsFromUnknown(value: unknown): ScheduleCsvIssueRows | null {
  if (!value || typeof value !== "object") return null;
  const rowDetails = (value as { issueRows?: unknown }).issueRows;
  if (!rowDetails || typeof rowDetails !== "object") return null;
  const details = rowDetails as Record<string, unknown>;
  const missingJobIdRows = normalizeRows(details.missingJobIdRows);
  const invalidScheduleDateRows = normalizeRows(details.invalidScheduleDateRows);
  if (!missingJobIdRows || !invalidScheduleDateRows) return null;
  return { missingJobIdRows, invalidScheduleDateRows };
}

function formatIssueRows(issueRows: ScheduleCsvIssueRows | null): string {
  if (!issueRows) return "";
  const formatGroup = (label: string, rows: number[]) => {
    if (!rows.length) return "";
    const ranges: string[] = [];
    let start = rows[0]!;
    let end = start;
    for (const row of rows.slice(1)) {
      if (row === end + 1) {
        end = row;
        continue;
      }
      ranges.push(start === end ? `${start}` : `${start}-${end}`);
      start = end = row;
    }
    ranges.push(start === end ? `${start}` : `${start}-${end}`);
    const count = rows.length;
    return `${label}: ${count} visit${count === 1 ? "" : "s"} (CSV row${count === 1 ? "" : "s"} ${ranges.join(", ")}).`;
  };
  return [
    formatGroup("Missing job ID", issueRows.missingJobIdRows),
    formatGroup("Invalid appointment date", issueRows.invalidScheduleDateRows),
  ].filter(Boolean).join(" ");
}

export function safeScheduleCsvImportErrorMessage(error: unknown): string {
  return error instanceof ScheduleCsvImportError
    ? [error.message, formatIssueRows(error.issueRows)].filter(Boolean).join(" ")
    : GENERIC_SCHEDULE_IMPORT_ERROR;
}

export function safeScheduleCsvLogMessage(errorMessage: unknown, metadata?: unknown): string {
  if (typeof errorMessage !== "string") return GENERIC_SCHEDULE_IMPORT_ERROR;
  const matchingCode = (Object.keys(SCHEDULE_IMPORT_ERROR_MESSAGES) as ScheduleCsvImportErrorCode[])
    .find(code => SCHEDULE_IMPORT_ERROR_MESSAGES[code] === errorMessage);
  if (!matchingCode) return LEGACY_SCHEDULE_IMPORT_MESSAGES[errorMessage] ?? GENERIC_SCHEDULE_IMPORT_ERROR;
  const baseMessage = SCHEDULE_IMPORT_ERROR_MESSAGES[matchingCode];
  const issueRows = issueRowsFromUnknown(metadata);
  if (!issueRows) return baseMessage;
  const relevantIssueRows = {
    missingJobIdRows:
      matchingCode === "missing_job_ids" || matchingCode === "missing_job_ids_and_invalid_dates"
        ? issueRows.missingJobIdRows
        : [],
    invalidScheduleDateRows:
      matchingCode === "invalid_schedule_dates" || matchingCode === "missing_job_ids_and_invalid_dates"
        ? issueRows.invalidScheduleDateRows
        : [],
  };
  const details = formatIssueRows(relevantIssueRows);
  return details ? `${baseMessage} ${details}` : baseMessage;
}

export function isNoActiveScheduleVisitsError(error: unknown): boolean {
  return error instanceof ScheduleCsvImportError && error.code === "no_active_visits";
}

export const date = (value: string | null) => {
  if (!value) return null;
  const match = value.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})(?:\s+(\d{1,2}):(\d{2}))?/);
  const parsed = match
    ? new Date(`${match[3]!.length === 2 ? "20" : ""}${match[3]}-${match[2]!.padStart(2, "0")}-${match[1]!.padStart(2, "0")}T${(match[4] ?? "00").padStart(2, "0")}:${match[5] ?? "00"}:00Z`)
    : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const parseRows = (content: Buffer) =>
  (parse(content, {
    columns: (headers: string[]) => headers.map(header => header.toLowerCase().replace(/[\s-]+/g, "_").trim()),
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
    bom: true,
    info: true,
    raw: true,
  }) as Array<{ record: Record<string, string>; raw: string; info: { lines: number } }>).map(({ record, raw, info }) => {
    const recordText = raw.replace(/^(?:\r\n|\r|\n)+/, "").replace(/(?:\r\n|\r|\n)+$/, "");
    const embeddedLineBreaks = recordText.match(/\r\n|\r|\n/g)?.length ?? 0;
    return { record, csvRowNumber: Math.max(1, info.lines - embeddedLineBreaks) };
  });

const value = (record: Record<string, string>, keys: string[]) => {
  for (const key of keys) {
    if (record[key]?.trim()) return record[key].trim();
  }
  return null;
};

const jobRefKey = (ref: string) => ref.trim().toLowerCase().replace(/\s+/g, " ");

function ukVisitDate(value: string | null): Date | null {
  if (!value) return null;
  const match = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (!match) return null;
  const [, day, month, year, hour = "00", minute = "00"] = match;
  const utc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== Number(year) ||
    check.getUTCMonth() !== Number(month) - 1 ||
    check.getUTCDate() !== Number(day) ||
    Number(hour) > 23 ||
    Number(minute) > 59
  ) return null;
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", timeZoneName: "shortOffset" });
  const offset = formatter.formatToParts(check).find(part => part.type === "timeZoneName")?.value === "GMT+1" ? 1 : 0;
  return new Date(utc - offset * 3600000);
}

export function parseOutstandingScheduleCsv(
  content: Buffer,
  filename: string,
  jobTypesByRef: ReadonlyMap<string, string> = new Map(),
) {
  const preview = parseOutstandingScheduleCsvPreview(content, filename, jobTypesByRef);
  if (preview.invalidRows.length) {
    const issueRows: ScheduleCsvIssueRows = {
      missingJobIdRows: preview.invalidRows.filter(row => row.issues.includes("missing_job_id")).map(row => row.csvRowNumber),
      invalidScheduleDateRows: preview.invalidRows.filter(row => row.issues.includes("invalid_schedule_date")).map(row => row.csvRowNumber),
    };
    const missingJobIds = issueRows.missingJobIdRows.length > 0;
    const invalidDates = issueRows.invalidScheduleDateRows.length > 0;
    const code = missingJobIds && invalidDates
      ? "missing_job_ids_and_invalid_dates"
      : missingJobIds
        ? "missing_job_ids"
        : "invalid_schedule_dates";
    throw new ScheduleCsvImportError(code, issueRows);
  }
  return preview.visits;
}

export function parseOutstandingScheduleCsvPreview(
  content: Buffer,
  filename: string,
  jobTypesByRef: ReadonlyMap<string, string> = new Map(),
) {
  const input = parseRows(content);
  const headers = Object.keys(input[0]?.record ?? {}).length
    ? Object.keys(input[0]!.record)
    : ((parse(content, { to_line: 1, bom: true, trim: true }) as string[][])[0] ?? [])
      .map(header => header.toLowerCase().replace(/[\s-]+/g, "_").trim());

  if (!headers.some(header => ["id", "job_number", "job_ref", "job_id", "reference"].includes(header))) {
    throw new ScheduleCsvImportError("missing_job_id_column");
  }
  if (!headers.some(header => ["appointment_date", "visit_startdate", "visit_start", "appointment", "planned_date"].includes(header))) {
    throw new ScheduleCsvImportError("missing_schedule_date_column");
  }

  const activeVisits = input.flatMap(({ record, csvRowNumber }) => {
    const jobRef = value(record, ["id", "job_number", "job_ref", "job_id", "reference"]);
    const scheduled = ukVisitDate(value(record, ["visit_startdate", "visit_start", "appointment_date", "appointment", "planned_date"]));
    const completed = date(value(record, ["completeddate", "completion_date", "completed_date", "date_completed"]));
    const visitStatus = value(record, ["visit_status"])?.toLowerCase();
    const jobStatus = value(record, ["job_status", "status"])?.toLowerCase();
    if (
      completed ||
      ["completed", "cancelled", "canceled"].includes(jobStatus ?? "") ||
      ["complete", "completed", "cancelled", "canceled", "aborted"].includes(visitStatus ?? "")
    ) return [];
    return [{ record, jobRef, scheduled, csvRowNumber }];
  });

  if (activeVisits.length === 0) throw new ScheduleCsvImportError("no_active_visits");

  const invalidRows: ScheduleCsvPreviewInvalidRow[] = activeVisits.flatMap(({ record, jobRef, scheduled, csvRowNumber }) => {
    const issues: ScheduleCsvPreviewInvalidRow["issues"] = [];
    if (!jobRef) issues.push("missing_job_id");
    if (!scheduled) issues.push("invalid_schedule_date");
    if (!issues.length) return [];
    return [{
      csvRowNumber,
      jobRef,
      scheduledValue: value(record, ["visit_startdate", "visit_start", "appointment_date", "appointment", "planned_date"]),
      issues,
    }];
  });
  const validVisits = activeVisits.flatMap(({ record, jobRef, scheduled }) => {
    if (!jobRef || !scheduled) return [];
    const asset = value(record, ["job_reference", "asset_ref", "asset_number"]) ??
      (value(record, ["job_description", "description"])?.match(/^(\d+)\s*[-–]/)?.[1] ?? null);
    return [{
      externalId: `joblogic:scheduled:${jobRef!.trim().toLowerCase()}:${scheduled!.toISOString()}`,
      jobRef: jobRef!,
      jobType: value(record, ["job_type"]) ?? jobTypesByRef.get(jobRefKey(jobRef!)) ?? null,
      assetRef: asset,
      site: value(record, ["job_site", "site", "customer"]),
      engineer: value(record, ["engineer", "first_engineer", "last_engineer"]),
      status: value(record, ["job_status", "status"]),
      scheduledAt: scheduled!,
      completedAt: null,
      sourceFile: filename,
    }];
  });
  // A repeated JobLogic row resolves to the last row in the replacement transaction.
  // Mirror that behavior in previews so the counts and diffs match the committed snapshot.
  const uniqueVisits = new Map(validVisits.map(visit => [visit.externalId, visit]));
  return { visits: [...uniqueVisits.values()], invalidRows };
}