import { parse } from "csv-parse/sync";

export type JobCostRow = {
  jobRef: string;
  site: string | null;
  postcode: string | null;
  jobStatus: string | null;
  completedAt: string | null;
  reportedTotalCost: number | null;
};

export type EngineerCostGroup = {
  jobRef: string;
  components: Record<string, number | null>;
};

const csvRows = (body: string) => parse(body, {
  columns: (headers: string[]) => headers.map(header => header.trim().toLowerCase().replace(/[^a-z0-9]/g, "")),
  skip_empty_lines: true,
  relax_column_count: false,
  bom: true,
  trim: true,
}) as Record<string, string>[];

const amount = (value: string | undefined): number | null => {
  if (!value?.trim()) return null;
  const parsed = Number(value.replace(/[£$,]/g, "").trim());
  return Number.isFinite(parsed) ? parsed : null;
};

export function parseAllInJobCostReport(body: string): JobCostRow[] {
  const records = csvRows(body);
  if (!records.length || !("id" in records[0]!) || !("totaljobcost" in records[0]!)) {
    throw new Error("This does not look like the Joblogic All in Job report.");
  }
  return records.flatMap(record => {
    const jobRef = record.id?.trim();
    if (!jobRef) return [];
    return [{
      jobRef,
      site: record.site?.trim() || null,
      postcode: record.postcode?.trim() || null,
      jobStatus: record.jobstatus?.trim() || null,
      completedAt: record.datecomplete?.trim() || null,
      reportedTotalCost: amount(record.totaljobcost),
    }];
  });
}

export function parseEngineerJobCostReport(body: string): EngineerCostGroup[] {
  const records = csvRows(body);
  if (!records.length || !("id" in records[0]!) || !("timesheetentrydescription" in records[0]!)) {
    throw new Error("This does not look like the Joblogic Engineer Job Cost report.");
  }
  const byJob = new Map<string, Record<string, number | null>>();
  for (const record of records) {
    const jobRef = record.id?.trim();
    if (!jobRef) continue;
    const components = byJob.get(jobRef) ?? {
      partsCost: null, labourCost: null, labourQuantity: 0,
      mileageCost: null, mileageQuantity: 0, travelCost: null, travelQuantity: 0,
    };
    const description = (record.timesheetentrydescription ?? "").toLowerCase();
    const quantity = amount(record.quantity);
    const unitCost = amount(record.unitcostvalue);
    const category = description.includes("mileage")
      ? "mileage"
      : description.includes("travel")
        ? "travel"
        : description.includes("labour") || description.includes("labor")
          ? "labour"
          : "parts";
    if (category === "parts") {
      if (quantity != null && unitCost != null && unitCost > 0) components.partsCost = (components.partsCost ?? 0) + quantity * unitCost;
    } else {
      const quantityKey = `${category}Quantity`;
      const costKey = `${category}Cost`;
      if (quantity != null) components[quantityKey] = (components[quantityKey] ?? 0) + quantity;
      if (quantity != null && unitCost != null && unitCost > 0) components[costKey] = (components[costKey] ?? 0) + quantity * unitCost;
    }
    byJob.set(jobRef, components);
  }
  return [...byJob].map(([jobRef, components]) => ({ jobRef, components }));
}

export function countEngineerJobCostRows(body: string): number {
  return csvRows(body).length;
}
