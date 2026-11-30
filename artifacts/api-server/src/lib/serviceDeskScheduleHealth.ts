export const SERVICE_DESK_SCHEDULE_FRESHNESS_HOURS = 24;
export const SERVICE_DESK_SCHEDULE_FRESHNESS_MS = SERVICE_DESK_SCHEDULE_FRESHNESS_HOURS * 60 * 60 * 1000;

export interface ScheduleIngestionRecord {
  createdAt: Date | string;
  status: string;
  rowsImported?: number | null;
  source?: string | null;
  filesFound?: number | null;
  filesProcessed?: number | null;
}

const timeOf = (record: ScheduleIngestionRecord) =>
  record.createdAt instanceof Date ? record.createdAt.getTime() : new Date(record.createdAt).getTime();

const newestFirst = <T extends ScheduleIngestionRecord>(records: readonly T[]) =>
  [...records].sort((a, b) => timeOf(b) - timeOf(a));

export function deriveServiceDeskScheduleHealth(
  scheduleImports: readonly ScheduleIngestionRecord[],
  pollRuns: readonly ScheduleIngestionRecord[],
  now: Date = new Date(),
) {
  const latestSuccessfulImport = newestFirst(scheduleImports).find(
    record => record.status === "success" && (
      record.rowsImported == null || Number(record.rowsImported) > 0
    ),
  ) ?? null;
  const latestPoll = newestFirst(pollRuns)[0] ?? null;
  const newestPollRuns = newestFirst(pollRuns);

  let consecutivePollFailures = 0;
  for (const poll of newestPollRuns) {
    if (poll.status === "success") break;
    consecutivePollFailures++;
  }

  const latestPollFailure = consecutivePollFailures > 0 ? latestPoll : null;
  if (
    latestPollFailure &&
    latestSuccessfulImport &&
    timeOf(latestSuccessfulImport) > timeOf(latestPollFailure)
  ) {
    consecutivePollFailures = 0;
  }

  const lastSuccessfulImportAt = latestSuccessfulImport
    ? new Date(timeOf(latestSuccessfulImport))
    : null;
  const freshness = !lastSuccessfulImportAt
    ? "never"
    : now.getTime() - lastSuccessfulImportAt.getTime() > SERVICE_DESK_SCHEDULE_FRESHNESS_MS
      ? "stale"
      : "fresh";

  return {
    latestSuccessfulImport,
    lastSuccessfulImportAt,
    freshness,
    latestPoll,
    consecutivePollFailures,
    lastPollFailureAt: consecutivePollFailures > 0 && latestPollFailure
      ? new Date(timeOf(latestPollFailure))
      : null,
  } as const;
}