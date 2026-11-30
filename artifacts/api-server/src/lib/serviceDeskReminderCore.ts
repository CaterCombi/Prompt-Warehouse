const SERVICE_DESK_TIME_ZONE = "Europe/London";
const DAY_MS = 24 * 60 * 60 * 1000;

type CalendarDate = {
  year: number;
  month: number;
  day: number;
};

export type UpcomingServiceAnniversary = {
  dueDate: string;
  daysUntilDue: number;
};

export type RentalReminderAsset = {
  assetRef: string;
  description?: string | null;
  customer?: string | null;
};

function calendarDateInLondon(instant: Date): CalendarDate {
  if (!Number.isFinite(instant.getTime())) {
    throw new Error("A valid date is required to calculate the rental service anniversary");
  }

  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: SERVICE_DESK_TIME_ZONE,
      calendar: "gregory",
      numberingSystem: "latn",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(instant).map(({ type, value }) => [type, value]),
  );

  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
  };
}

function calendarDateKey({ year, month, day }: CalendarDate): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function calendarOrdinal({ year, month, day }: CalendarDate): number {
  return Date.UTC(year, month - 1, day);
}

function anniversaryInYear(installation: CalendarDate, year: number): CalendarDate {
  const lastDayOfMonth = new Date(Date.UTC(year, installation.month, 0)).getUTCDate();
  return {
    year,
    month: installation.month,
    day: Math.min(installation.day, lastDayOfMonth),
  };
}

export function getUpcomingServiceAnniversary(
  installationDate: Date,
  now: Date = new Date(),
): UpcomingServiceAnniversary | null {
  const installation = calendarDateInLondon(installationDate);
  const today = calendarDateInLondon(now);
  const todayKey = calendarDateKey(today);

  if (calendarDateKey(installation) > todayKey) return null;

  let dueDate = anniversaryInYear(installation, today.year);
  if (calendarDateKey(dueDate) <= todayKey) {
    dueDate = anniversaryInYear(installation, today.year + 1);
  }

  const daysUntilDue = (calendarOrdinal(dueDate) - calendarOrdinal(today)) / DAY_MS;
  return { dueDate: calendarDateKey(dueDate), daysUntilDue };
}

export function normaliseReminderAssetRef(ref: string): string {
  const normalized = ref.trim().toLowerCase();
  return normalized.replace(/^0+/, "") || normalized;
}

export function parseReminderAssetRefs(value: string | null): string[] {
  return (value ?? "")
    .split(/[,;]|\s+-|-\s+/)
    .map(normaliseReminderAssetRef)
    .filter(Boolean);
}

export function formatReminderDate(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error("A calendar date in YYYY-MM-DD format is required");

  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))));
}

function singleLine(value: string | null | undefined): string | null {
  const cleaned = value?.replace(/\s+/g, " ").trim();
  return cleaned || null;
}

export function buildRentalReminderEmail(
  asset: RentalReminderAsset,
  installationDate: Date,
  dueDate: string,
  daysUntilDue: number,
): { subject: string; content: string } {
  const assetRef = singleLine(asset.assetRef) ?? "Unknown asset";
  const customer = singleLine(asset.customer);
  const description = singleLine(asset.description);
  const installationDateLabel = formatReminderDate(calendarDateKey(calendarDateInLondon(installationDate)));
  const dueDateLabel = formatReminderDate(dueDate);
  const lines = [
    `The annual service for rental asset ${assetRef} is due in ${daysUntilDue} days, on ${dueDateLabel}.`,
    `Installation date: ${installationDateLabel}.`,
    customer ? `Site/customer: ${customer}.` : null,
    description ? `Equipment: ${description}.` : null,
    "",
    "Please arrange the service before the due date.",
  ].filter((line): line is string => line !== null);

  return {
    subject: `Annual rental service due in ${daysUntilDue} days — ${assetRef}`,
    content: lines.join("\n"),
  };
}