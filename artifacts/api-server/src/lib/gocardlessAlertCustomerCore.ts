export type GoCardlessCustomerLookupResource = "customers" | "mandates" | "payments" | "subscriptions";

export type GoCardlessAlertEventReference = {
  resourceType: string | null;
  resourceId: string | null;
  customerId: string | null;
  rawEvent: Record<string, unknown>;
};

export type GoCardlessResourceLookup = (
  resourceType: GoCardlessCustomerLookupResource,
  resourceId: string,
) => Promise<Record<string, unknown>>;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function linkedId(value: unknown, key: string): string | null {
  return text(record(record(value).links)[key]);
}

function isLookupResource(value: string): value is GoCardlessCustomerLookupResource {
  return value === "customers" || value === "mandates" || value === "payments" || value === "subscriptions";
}

export async function resolveGoCardlessAlertCustomerId(
  event: GoCardlessAlertEventReference,
  findResource: GoCardlessResourceLookup,
): Promise<string | null> {
  const fromEvent = event.customerId?.trim() || linkedId(event.rawEvent, "customer");
  if (fromEvent) return fromEvent;

  if (event.resourceType === "customers") return event.resourceId?.trim() || null;
  if (!event.resourceType || !isLookupResource(event.resourceType) || !event.resourceId?.trim()) return null;

  const resource = await findResource(event.resourceType, event.resourceId);
  const fromResource = linkedId(resource, "customer");
  if (fromResource) return fromResource;

  const mandateId = linkedId(resource, "mandate");
  if (!mandateId || event.resourceType === "mandates") return null;

  const mandate = await findResource("mandates", mandateId);
  return linkedId(mandate, "customer");
}
