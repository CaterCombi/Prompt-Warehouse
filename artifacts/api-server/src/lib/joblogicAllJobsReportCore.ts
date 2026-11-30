export type AllJobsFtpFile = {
  name: string;
  type: number;
  modifiedAt?: Date | null;
  size?: number;
};

export const MAX_ALL_JOBS_REPORT_AGE_DAYS = 35;
export const ALL_JOBS_REPORT_MAX_AGE_DAYS_ENV = "JOBLOGIC_ALL_JOBS_MAX_AGE_DAYS";
export const ALL_JOBS_REPORT_WARNING_LEAD_DAYS_ENV = "JOBLOGIC_ALL_JOBS_WARNING_LEAD_DAYS";
export const DEFAULT_ALL_JOBS_REPORT_WARNING_LEAD_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function validateAllJobsReportMaxAgeDays(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("Maximum report age must be a non-negative number of days");
  }
  return value;
}

export function resolveAllJobsReportMaxAgeDays(
  configuredValue: string | undefined = process.env[ALL_JOBS_REPORT_MAX_AGE_DAYS_ENV],
): number {
  if (configuredValue === undefined) return MAX_ALL_JOBS_REPORT_AGE_DAYS;

  const value = configuredValue.trim();
  if (value === "") {
    throw new Error(`${ALL_JOBS_REPORT_MAX_AGE_DAYS_ENV} must be a non-negative number of days`);
  }

  const maxAgeDays = Number(value);
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
    throw new Error(`${ALL_JOBS_REPORT_MAX_AGE_DAYS_ENV} must be a non-negative number of days`);
  }
  return validateAllJobsReportMaxAgeDays(maxAgeDays);
}

export function validateAllJobsReportWarningLeadDays(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error("Report warning lead time must be a non-negative number of days");
  }
  return value;
}

export function resolveAllJobsReportWarningLeadDays(
  configuredValue: string | undefined = process.env[ALL_JOBS_REPORT_WARNING_LEAD_DAYS_ENV],
): number {
  if (configuredValue === undefined) return DEFAULT_ALL_JOBS_REPORT_WARNING_LEAD_DAYS;

  const value = configuredValue.trim();
  if (value === "") {
    throw new Error(`${ALL_JOBS_REPORT_WARNING_LEAD_DAYS_ENV} must be a non-negative number of days`);
  }

  const leadDays = Number(value);
  if (!Number.isFinite(leadDays) || leadDays < 0) {
    throw new Error(`${ALL_JOBS_REPORT_WARNING_LEAD_DAYS_ENV} must be a non-negative number of days`);
  }
  return validateAllJobsReportWarningLeadDays(leadDays);
}

export type JoblogicAllJobsReportFile = {
  filename: string;
  sourceModifiedAt: string;
};

export type JoblogicAllJobsReportEarlyWarning = JoblogicAllJobsReportFile & {
  ageDays: number;
  maxAgeDays: number;
  remainingDays: number;
};

export function assessAllJobsReportEarlyWarning(
  modifiedAt: Date,
  now: Date,
  maxAgeDays: number,
  warningLeadDays: number,
): Omit<JoblogicAllJobsReportEarlyWarning, "filename" | "sourceModifiedAt"> & {
  shouldWarn: boolean;
} {
  validateAllJobsReportMaxAgeDays(maxAgeDays);
  validateAllJobsReportWarningLeadDays(warningLeadDays);
  const freshness = assessAllJobsReportFreshness(modifiedAt, now, maxAgeDays);
  const remainingDays = maxAgeDays - freshness.ageDays;
  return {
    shouldWarn: warningLeadDays > 0
      && freshness.ageDays >= maxAgeDays - warningLeadDays
      && remainingDays >= 0,
    ageDays: freshness.ageDays,
    maxAgeDays,
    remainingDays,
  };
}

function formatReportDays(days: number): string {
  return days < 0.1 ? "<0.1 days" : `${days.toFixed(1)} days`;
}

export function buildAllJobsReportEarlyWarningEmail(
  warning: JoblogicAllJobsReportEarlyWarning,
): { subject: string; content: string } {
  return {
    subject: "Joblogic All Jobs report approaching its age limit",
    content: [
      `The newest Joblogic All Jobs report is approaching its age limit.`,
      ``,
      `Report: ${warning.filename}`,
      `Current age: ${formatReportDays(warning.ageDays)}`,
      `Configured age limit: ${formatReportDays(warning.maxAgeDays)}`,
      `Time remaining before the limit: ${formatReportDays(warning.remainingDays)}`,
      ``,
      `Please request a fresh Joblogic export before the report reaches its configured age limit.`,
    ].join("\n"),
  };
}

export type AllJobsReportFreshness = {
  stale: boolean;
  ageDays: number;
};

export type MonthlyAllJobsReportObservation = {
  status: "missing" | "fresh" | "stale";
  filename: string | null;
  sourceModifiedAt: string | null;
  ageDays: number | null;
  maxAgeDays: number;
  observedAt: string;
};

export function buildMonthlyAllJobsReportObservation(
  result:
    | { status: "uploaded" | "already_uploaded"; filename: string; sourceModifiedAt: string }
    | { status: "stale"; filename: string; sourceModifiedAt: string; ageDays: number; maxAgeDays: number }
    | { status: "no_report" },
  observedAt: Date,
  configuredMaxAgeDays: number,
): MonthlyAllJobsReportObservation {
  if (!(observedAt instanceof Date) || !Number.isFinite(observedAt.getTime())) {
    throw new Error("A valid observation time is required for an All Jobs report");
  }
  if (!Number.isFinite(configuredMaxAgeDays) || configuredMaxAgeDays < 0) {
    throw new Error("Maximum report age must be a non-negative number of days");
  }

  const observedAtIso = observedAt.toISOString();
  if (result.status === "no_report") {
    return {
      status: "missing",
      filename: null,
      sourceModifiedAt: null,
      ageDays: null,
      maxAgeDays: configuredMaxAgeDays,
      observedAt: observedAtIso,
    };
  }

  const sourceModifiedAt = new Date(result.sourceModifiedAt);
  const maxAgeDays = result.status === "stale" ? result.maxAgeDays : configuredMaxAgeDays;
  const freshness = assessAllJobsReportFreshness(sourceModifiedAt, observedAt, maxAgeDays);
  return {
    status: freshness.stale ? "stale" : "fresh",
    filename: result.filename,
    sourceModifiedAt: sourceModifiedAt.toISOString(),
    ageDays: freshness.ageDays,
    maxAgeDays,
    observedAt: observedAtIso,
  };
}

export function assessAllJobsReportFreshness(
  modifiedAt: Date | null | undefined,
  now: Date,
  maxAgeDays = MAX_ALL_JOBS_REPORT_AGE_DAYS,
): AllJobsReportFreshness {
  if (!(modifiedAt instanceof Date) || !Number.isFinite(modifiedAt.getTime())) {
    throw new Error("Modified time was missing for an All Jobs report");
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error("A valid current time is required to check report freshness");
  }
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
    throw new Error("Maximum report age must be a non-negative number of days");
  }

  const ageMs = now.getTime() - modifiedAt.getTime();
  return {
    stale: ageMs > maxAgeDays * DAY_MS,
    ageDays: ageMs / DAY_MS,
  };
}

type LondonDateParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
};

function getLondonDateParts(instant: Date): LondonDateParts {
  if (!Number.isFinite(instant.getTime())) {
    throw new Error("A valid instant is required for the London schedule");
  }

  const values = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(instant).map(({ type, value }) => [type, value]),
  );

  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
  };
}

function calendarDateKey(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function getLondonDateKey(instant: Date): string {
  const local = getLondonDateParts(instant);
  return calendarDateKey(local.year, local.month, local.day);
}

export function buildAllJobsSharePointFilename(modifiedAt: Date): string {
  if (!(modifiedAt instanceof Date) || !Number.isFinite(modifiedAt.getTime())) {
    throw new Error("Modified time was missing for an All Jobs report");
  }
  return `All Jobs ${getLondonDateKey(modifiedAt)}.csv`;
}

export function isLondonAtOrAfterTime(
  instant: Date,
  hour: number,
  minute: number,
): boolean {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23
    || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error("London schedule time must use a valid hour and minute");
  }

  const local = getLondonDateParts(instant);
  return local.hour > hour || (local.hour === hour && local.minute >= minute);
}

export function lastWorkingDateKeyForMonth(
  year: number,
  month: number,
  bankHolidayDates: ReadonlySet<string>,
): string {
  if (!Number.isInteger(year) || year < 1
    || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error("A valid year and month are required");
  }

  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  for (let day = lastDay; day >= 1; day--) {
    const date = new Date(Date.UTC(year, month - 1, day));
    const dayOfWeek = date.getUTCDay();
    const key = calendarDateKey(year, month, day);
    if (dayOfWeek !== 0 && dayOfWeek !== 6 && !bankHolidayDates.has(key)) {
      return key;
    }
  }

  throw new Error("No working day exists in the requested month");
}

export function isLastWorkingDayOfLondonMonth(
  instant: Date,
  bankHolidayDates: ReadonlySet<string>,
): boolean {
  const local = getLondonDateParts(instant);
  return getLondonDateKey(instant) === lastWorkingDateKeyForMonth(
    local.year,
    local.month,
    bankHolidayDates,
  );
}

export function parseEnglandAndWalesBankHolidayDates(payload: unknown): Set<string> {
  if (!payload || typeof payload !== "object") {
    throw new Error("GOV.UK returned an invalid bank holiday calendar");
  }

  const region = (payload as Record<string, unknown>)["england-and-wales"];
  if (!region || typeof region !== "object") {
    throw new Error("GOV.UK bank holiday calendar did not include England and Wales");
  }

  const events = (region as Record<string, unknown>).events;
  if (!Array.isArray(events)) {
    throw new Error("GOV.UK bank holiday calendar did not include holiday dates");
  }

  const dates = events
    .map((event) => event && typeof event === "object"
      ? (event as Record<string, unknown>).date
      : null)
    .filter((date): date is string =>
      typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date),
    );

  if (dates.length === 0) {
    throw new Error("GOV.UK bank holiday calendar contained no valid dates");
  }

  return new Set(dates);
}

export function selectNewestAllJobsReport<T extends AllJobsFtpFile>(
  files: readonly T[],
): T | null {
  const candidates = files.filter(
    (file) => file.type === 1 && /^All Jobs_.*\.csv$/i.test(file.name),
  );
  if (candidates.length === 0) return null;

  if (candidates.some(
    (file) => !(file.modifiedAt instanceof Date)
      || !Number.isFinite(file.modifiedAt.getTime()),
  )) {
    throw new Error("Modified time was missing for an All Jobs report");
  }

  return candidates.reduce((newest, candidate) =>
    candidate.modifiedAt!.getTime() > newest.modifiedAt!.getTime()
      ? candidate
      : newest,
  );
}
