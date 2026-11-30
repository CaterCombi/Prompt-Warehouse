export type MarketingRange = "7d" | "30d" | "60d" | "90d";

export function marketingDateRangeForRange(range: MarketingRange) {
  const end = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - 1));
  const days = Number.parseInt(range, 10);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - days + 1);
  const comparisonEnd = new Date(start);
  comparisonEnd.setUTCDate(comparisonEnd.getUTCDate() - 1);
  const comparisonStart = new Date(comparisonEnd);
  comparisonStart.setUTCDate(comparisonStart.getUTCDate() - days + 1);
  const toIsoDate = (date: Date) => date.toISOString().slice(0, 10);
  return {
    key: `rolling:${range}`,
    startDate: toIsoDate(start),
    endDate: toIsoDate(end),
    comparisonStartDate: toIsoDate(comparisonStart),
    comparisonEndDate: toIsoDate(comparisonEnd),
  };
}
