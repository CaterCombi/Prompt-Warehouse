export function isSalePriceColumn(displayName: string | undefined): boolean {
  const normalized = (displayName ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return [
    "sale price (exc vat)",
    "sale price (excluding vat)",
  ].includes(normalized);
}

export function parseSharePointSalePrice(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value == null) return null;

  let amount = String(value).trim();
  if (!amount) return null;
  const parenthesizedNegative = amount.startsWith("(") && amount.endsWith(")");
  if (parenthesizedNegative) amount = amount.slice(1, -1).trim();
  amount = amount.replace(/[£$€,\s\u00a0]/g, "");
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(amount)) return null;

  const parsed = Number(amount);
  if (!Number.isFinite(parsed)) return null;
  return parenthesizedNegative ? -Math.abs(parsed) : parsed;
}
