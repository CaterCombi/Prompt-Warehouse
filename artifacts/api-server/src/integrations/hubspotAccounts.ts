import { logger } from "../lib/logger.js";

const HUBSPOT_API = "https://api.hubapi.com";
const HUBSPOT_TIMEOUT_MS = 12_000;

type HubSpotCompany = {
  id: string;
  properties?: { name?: string | null; domain?: string | null };
};

type HubSpotContact = {
  id: string;
  properties?: { email?: string | null };
};

type HubSpotAssociationBatch = {
  results?: Array<{ from: { id: string }; to: Array<{ id: string }> }>;
};

type HubSpotCustomer = {
  id: string;
  email: string | null;
  companyName: string | null;
};

export type HubSpotDealMatch = {
  id: string;
  name: string;
  companyId: string | null;
  companyName: string | null;
};

export type CreditCheckHubSpotWrite = {
  dealId: string;
  decision: "APPROVE" | "REFER" | "DECLINE";
  checkedAt: Date;
  companyName: string;
  companyNumber: string | null;
  creditScore: number | null;
  creditLimit: number | null;
  reasons: string[];
  referralOwnerId: string | null;
};

export type HubSpotCompanyMatch = {
  id: string;
  name: string;
  domain: string | null;
};

export type HubSpotOwner = {
  id: string;
  name: string;
  email: string | null;
};

export class HubSpotAccountsError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "HubSpotAccountsError";
    this.statusCode = statusCode;
  }
}

function hubSpotToken(): string {
  const token = process.env.HUBSPOT_TOKEN ?? process.env.HUBSPOT_ACCESS_TOKEN;
  if (!token) throw new HubSpotAccountsError("HubSpot is not configured.", 503);
  return token;
}

function errorStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const value = error as { response?: { statusCode?: number }; statusCode?: number };
  return value.response?.statusCode ?? value.statusCode ?? null;
}

async function requestHubSpot<T>(method: string, path: string, body?: unknown): Promise<T> {
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(`${HUBSPOT_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${hubSpotToken()}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(HUBSPOT_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn({
      upstream: "hubspot",
      endpoint: path.split("?")[0],
      durationMs: Date.now() - startedAt,
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "HubSpot Accounts request failed");
    throw new HubSpotAccountsError("HubSpot could not be reached. Try again shortly.", 502);
  }

  logger.info({
    upstream: "hubspot",
    endpoint: path.split("?")[0],
    statusCode: response.status,
    durationMs: Date.now() - startedAt,
  }, "HubSpot Accounts request completed");
  if (!response.ok) {
    throw new HubSpotAccountsError(
      response.status === 401 || response.status === 403
        ? "HubSpot access is unavailable. Check the configured token and permissions."
        : "HubSpot could not complete the request. Try again shortly.",
      response.status === 429 ? 429 : response.status === 401 || response.status === 403 ? 503 : 502,
    );
  }
  return response.json() as Promise<T>;
}

function chunks<T>(values: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function normalizedCompanyName(name: string | null | undefined): string {
  return (name ?? "")
    .toLocaleLowerCase("en-GB")
    .replace(/\b(?:limited|ltd\.?)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

async function searchCompaniesByName(names: string[], exact: boolean): Promise<HubSpotCompany[]> {
  const uniqueNames = [...new Set(names.map(name => name.trim()).filter(Boolean))];
  const companies: HubSpotCompany[] = [];
  for (const nameBatch of chunks(uniqueNames, 5)) {
    const response = await requestHubSpot<{ results?: HubSpotCompany[] }>(
      "POST",
      "/crm/v3/objects/companies/search",
      {
        filterGroups: nameBatch.map(name => ({
          filters: [{
            propertyName: "name",
            operator: exact ? "EQ" : "CONTAINS_TOKEN",
            value: name,
          }],
        })),
        properties: ["name", "domain"],
        limit: 100,
      },
    );
    companies.push(...(response.results ?? []));
  }
  return companies;
}

export async function searchHubSpotCompanies(query: string): Promise<HubSpotCompanyMatch[]> {
  const matches = await searchCompaniesByName([query.trim()], false);
  return matches
    .filter(company => company.id && company.properties?.name)
    .slice(0, 20)
    .map(company => ({
      id: company.id,
      name: company.properties?.name ?? "",
      domain: company.properties?.domain ?? null,
    }));
}

export async function getHubSpotCompanyById(companyId: string): Promise<HubSpotCompanyMatch> {
  const response = await requestHubSpot<HubSpotCompany>(
    "GET",
    `/crm/v3/objects/companies/${encodeURIComponent(companyId)}?properties=name,domain`,
  );
  if (!response.id || !response.properties?.name) {
    throw new HubSpotAccountsError("That HubSpot company could not be found.", 404);
  }
  return {
    id: response.id,
    name: response.properties.name,
    domain: response.properties.domain ?? null,
  };
}

export async function fetchHubSpotOwners(): Promise<HubSpotOwner[]> {
  const response = await requestHubSpot<{
    results?: Array<{
      id: string;
      firstName?: string | null;
      lastName?: string | null;
      email?: string | null;
      archived?: boolean;
    }>;
  }>("GET", "/crm/v3/owners?limit=100");
  return (response.results ?? [])
    .filter(owner => !owner.archived)
    .map(owner => ({
      id: owner.id,
      name: [owner.firstName, owner.lastName].filter(Boolean).join(" ") || owner.email || owner.id,
      email: owner.email ?? null,
    }));
}

async function getDealCompanyAssociations(dealIds: string[]): Promise<Map<string, HubSpotCompanyMatch[]>> {
  const result = new Map<string, HubSpotCompanyMatch[]>();
  if (!dealIds.length) return result;

  const associationResponse = await requestHubSpot<HubSpotAssociationBatch>(
    "POST",
    "/crm/v4/associations/deals/companies/batch/read",
    { inputs: dealIds.map(id => ({ id })) },
  );
  const companiesByDeal = new Map<string, string[]>();
  for (const association of associationResponse.results ?? []) {
    const ids = association.to.map(company => company.id).filter(Boolean);
    if (ids.length) companiesByDeal.set(association.from.id, ids);
  }
  const companyIds = [...new Set([...companiesByDeal.values()].flat())];
  const companies = new Map<string, HubSpotCompany>();
  for (const companyBatch of chunks(companyIds, 100)) {
    const response = await requestHubSpot<{ results?: HubSpotCompany[] }>(
      "POST",
      "/crm/v3/objects/companies/batch/read",
      { inputs: companyBatch.map(id => ({ id })), properties: ["name", "domain"] },
    );
    for (const company of response.results ?? []) companies.set(company.id, company);
  }
  for (const [dealId, ids] of companiesByDeal) {
    result.set(dealId, ids.flatMap(id => {
      const company = companies.get(id);
      const name = company?.properties?.name;
      return name ? [{ id, name, domain: company?.properties?.domain ?? null }] : [];
    }));
  }
  return result;
}

export async function searchHubSpotDeals(query: string): Promise<HubSpotDealMatch[]> {
  const normalizedQuery = query.trim().replace(/\s+/g, " ");
  if (normalizedQuery.length < 2 || normalizedQuery.length > 120) {
    throw new HubSpotAccountsError("Enter at least two characters to search HubSpot deals.", 400);
  }
  const response = await requestHubSpot<{
    results?: Array<{ id: string; properties?: { dealname?: string | null } }>;
  }>("POST", "/crm/v3/objects/deals/search", {
    filterGroups: [{
      filters: [{ propertyName: "dealname", operator: "CONTAINS_TOKEN", value: normalizedQuery }],
    }],
    properties: ["dealname"],
    limit: 20,
  });
  const deals = (response.results ?? [])
    .filter(deal => deal.id && deal.properties?.dealname)
    .map(deal => ({ id: deal.id, name: deal.properties?.dealname ?? "" }));
  let associations = new Map<string, HubSpotCompanyMatch[]>();
  try {
    associations = await getDealCompanyAssociations(deals.map(deal => deal.id));
  } catch (error) {
    logger.warn({
      upstream: "hubspot",
      operation: "credit_check_deal_associations",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "HubSpot deal associations could not be loaded");
  }
  return deals.map(deal => {
    const company = associations.get(deal.id)?.[0];
    return {
      id: deal.id,
      name: deal.name,
      companyId: company?.id ?? null,
      companyName: company?.name ?? null,
    };
  });
}

export async function resolveHubSpotCompanyMatches(customers: HubSpotCustomer[]): Promise<Map<string, { companyId: string; companyName: string; method: "email" | "exact_name" }>> {
  const matches = new Map<string, { companyId: string; companyName: string; method: "email" | "exact_name" }>();
  const byEmail = new Map(customers
    .filter(customer => customer.email?.trim())
    .map(customer => [customer.email!.trim().toLocaleLowerCase("en-GB"), customer]));
  const emails = [...byEmail.keys()];
  const contactEmailById = new Map<string, string>();
  const emailCompanyIds = new Map<string, string>();
  const companyById = new Map<string, HubSpotCompany>();

  try {
    for (const emailBatch of chunks(emails, 5)) {
      const response = await requestHubSpot<{ results?: HubSpotContact[] }>(
        "POST",
        "/crm/v3/objects/contacts/search",
        {
          filterGroups: emailBatch.map(email => ({
            filters: [{ propertyName: "email", operator: "EQ", value: email }],
          })),
          properties: ["email"],
          limit: 100,
        },
      );
      for (const contact of response.results ?? []) {
        const email = contact.properties?.email?.trim().toLocaleLowerCase("en-GB");
        if (contact.id && email && byEmail.has(email)) contactEmailById.set(contact.id, email);
      }
    }

    for (const contactBatch of chunks([...contactEmailById.keys()], 100)) {
      const associationResponse = await requestHubSpot<HubSpotAssociationBatch>(
        "POST",
        "/crm/v4/associations/contacts/companies/batch/read",
        { inputs: contactBatch.map(id => ({ id })) },
      );
      for (const association of associationResponse.results ?? []) {
        const email = contactEmailById.get(association.from.id);
        const companyId = association.to[0]?.id;
        if (email && companyId && !emailCompanyIds.has(email)) emailCompanyIds.set(email, companyId);
      }
    }

    const associatedCompanyIds = [...new Set(emailCompanyIds.values())];
    for (const companyBatch of chunks(associatedCompanyIds, 100)) {
      const response = await requestHubSpot<{ results?: HubSpotCompany[] }>(
        "POST",
        "/crm/v3/objects/companies/batch/read",
        { inputs: companyBatch.map(id => ({ id })), properties: ["name", "domain"] },
      );
      for (const company of response.results ?? []) companyById.set(company.id, company);
    }
  } catch (error) {
    logger.warn({
      upstream: "hubspot",
      operation: "email_company_match",
      errorType: error instanceof Error ? error.name : "UnknownError",
    }, "GoCardless email matching is unavailable; exact company-name matching will still be attempted");
  }

  for (const [email, companyId] of emailCompanyIds) {
    const customer = byEmail.get(email);
    const companyName = companyById.get(companyId)?.properties?.name;
    if (customer && companyName) matches.set(customer.id, { companyId, companyName, method: "email" });
  }

  const unmatched = customers.filter(customer => !matches.has(customer.id) && customer.companyName?.trim());
  const companiesByName = await searchCompaniesByName(unmatched.map(customer => normalizedCompanyName(customer.companyName)), false);
  const companiesByNormalizedName = new Map<string, HubSpotCompany[]>();
  for (const company of companiesByName) {
    const name = normalizedCompanyName(company.properties?.name);
    if (!name) continue;
    companiesByNormalizedName.set(name, [...(companiesByNormalizedName.get(name) ?? []), company]);
  }
  for (const customer of unmatched) {
    const exactMatches = companiesByNormalizedName.get(normalizedCompanyName(customer.companyName));
    const company = exactMatches?.length === 1 ? exactMatches[0] : undefined;
    if (company?.properties?.name) {
      matches.set(customer.id, {
        companyId: company.id,
        companyName: company.properties.name,
        method: "exact_name",
      });
    }
  }
  return matches;
}

async function getAssociationTypeId(
  fromObject: "tasks" | "notes",
  toObject: "companies" | "deals" = "companies",
): Promise<number> {
  const response = await requestHubSpot<{ results?: Array<{ typeId: number; category?: string; label?: string | null }> }>(
    "GET",
    `/crm/v4/associations/${fromObject}/${toObject}/labels`,
  );
  const result = response.results?.find(item =>
    item.category === "HUBSPOT_DEFINED" && (item.label === null || item.label === ""),
  ) ?? response.results?.find(item => item.category === "HUBSPOT_DEFINED");
  if (!result) throw new HubSpotAccountsError("HubSpot company association type is unavailable.", 502);
  return result.typeId;
}

async function associateHubSpotObject(
  fromObject: "tasks" | "notes",
  objectId: string,
  toObject: "companies" | "deals",
  targetId: string,
): Promise<void> {
  const associationTypeId = await getAssociationTypeId(fromObject, toObject);
  await requestHubSpot(
    "PUT",
    `/crm/v4/objects/${fromObject}/${encodeURIComponent(objectId)}/associations/${toObject}/${encodeURIComponent(targetId)}/${associationTypeId}`,
  );
}

const CREDIT_CHECK_DEAL_PROPERTIES = [
  {
    name: "credit_check_decision",
    label: "Credit check decision",
    type: "enumeration",
    fieldType: "select",
    options: [
      { label: "Approve", value: "APPROVE", displayOrder: 0 },
      { label: "Refer", value: "REFER", displayOrder: 1 },
      { label: "Decline", value: "DECLINE", displayOrder: 2 },
    ],
  },
  { name: "credit_score", label: "Credit score", type: "number", fieldType: "number" },
  { name: "credit_limit", label: "Credit limit", type: "number", fieldType: "number" },
  { name: "credit_check_date", label: "Credit check date", type: "date", fieldType: "date" },
  { name: "credit_check_reasons", label: "Credit check reasons", type: "string", fieldType: "textarea" },
];

let creditPropertiesReady: Promise<void> | null = null;

async function ensureCreditCheckProperties(): Promise<void> {
  if (creditPropertiesReady) return creditPropertiesReady;
  creditPropertiesReady = (async () => {
    const groups = await requestHubSpot<{ results?: Array<{ name: string }> }>(
      "GET",
      "/crm/v3/properties/deals/groups",
    );
    if (!(groups.results ?? []).some(group => group.name === "credit_check")) {
      try {
        await requestHubSpot("POST", "/crm/v3/properties/deals/groups", {
          name: "credit_check",
          label: "Credit check",
          displayOrder: 1,
        });
      } catch {
        const refreshed = await requestHubSpot<{ results?: Array<{ name: string }> }>(
          "GET",
          "/crm/v3/properties/deals/groups",
        );
        if (!(refreshed.results ?? []).some(group => group.name === "credit_check")) throw new HubSpotAccountsError("HubSpot credit-check properties could not be prepared.", 502);
      }
    }

    let properties = await requestHubSpot<{ results?: Array<{ name: string }> }>(
      "GET",
      "/crm/v3/properties/deals?limit=500",
    );
    const names = new Set((properties.results ?? []).map(property => property.name));
    for (const property of CREDIT_CHECK_DEAL_PROPERTIES) {
      if (names.has(property.name)) continue;
      try {
        await requestHubSpot("POST", "/crm/v3/properties/deals", {
          ...property,
          groupName: "credit_check",
          description: "Updated by the Control Room Accounts credit-check workflow.",
        });
      } catch {
        properties = await requestHubSpot<{ results?: Array<{ name: string }> }>(
          "GET",
          "/crm/v3/properties/deals?limit=500",
        );
        if (!(properties.results ?? []).some(existing => existing.name === property.name)) {
          throw new HubSpotAccountsError("HubSpot credit-check properties could not be prepared.", 502);
        }
      }
      names.add(property.name);
    }
  })().catch(error => {
    creditPropertiesReady = null;
    throw error;
  });
  return creditPropertiesReady;
}

async function createCreditCheckNote(body: string, dealId: string, companyIds: string[]): Promise<void> {
  const note = await requestHubSpot<{ id: string }>("POST", "/crm/v3/objects/notes", {
    properties: { hs_timestamp: new Date().toISOString(), hs_note_body: body.slice(0, 5000) },
  });
  await associateHubSpotObject("notes", note.id, "deals", dealId);
  for (const companyId of companyIds) {
    await associateHubSpotObject("notes", note.id, "companies", companyId);
  }
}

async function createCreditCheckReferralTask(
  input: CreditCheckHubSpotWrite,
  companyIds: string[],
  body: string,
): Promise<void> {
  if (!input.referralOwnerId) {
    throw new HubSpotAccountsError("Set a referral owner in Accounts integration settings before linking a REFER check to HubSpot.", 400);
  }
  const task = await requestHubSpot<{ id: string }>("POST", "/crm/v3/objects/tasks", {
    properties: {
      hs_timestamp: input.checkedAt.toISOString(),
      hs_task_subject: `Credit check referral – ${input.companyName}`.slice(0, 250),
      hs_task_body: body.slice(0, 3000),
      hs_task_status: "NOT_STARTED",
      hs_task_priority: "HIGH",
      hubspot_owner_id: input.referralOwnerId,
    },
  });
  await associateHubSpotObject("tasks", task.id, "deals", input.dealId);
  for (const companyId of companyIds) {
    await associateHubSpotObject("tasks", task.id, "companies", companyId);
  }
}

export async function writeCreditCheckToHubSpot(input: CreditCheckHubSpotWrite): Promise<string | null> {
  await ensureCreditCheckProperties();
  const associations = await getDealCompanyAssociations([input.dealId]);
  const companies = associations.get(input.dealId) ?? [];
  const companyIds = companies.map(company => company.id);
  const checkedDate = new Date(Date.UTC(
    input.checkedAt.getUTCFullYear(),
    input.checkedAt.getUTCMonth(),
    input.checkedAt.getUTCDate(),
  )).getTime();
  await requestHubSpot(
    "PATCH",
    `/crm/v3/objects/deals/${encodeURIComponent(input.dealId)}`,
    {
      properties: {
        credit_check_decision: input.decision,
        credit_score: input.creditScore === null ? "" : String(input.creditScore),
        credit_limit: input.creditLimit === null ? "" : String(input.creditLimit),
        credit_check_date: String(checkedDate),
        credit_check_reasons: input.reasons.join("\n").slice(0, 5000),
      },
    },
  );
  const summary = [
    `Creditsafe check: ${input.decision}`,
    `Company: ${input.companyName}`,
    input.companyNumber ? `Company number: ${input.companyNumber}` : null,
    input.creditScore === null ? "Credit score: not available" : `Credit score: ${input.creditScore}`,
    input.creditLimit === null ? "Recommended limit: not available" : `Recommended limit: £${input.creditLimit.toLocaleString("en-GB")}`,
    `Checked: ${input.checkedAt.toISOString()}`,
    "Reasons:",
    ...(input.reasons.length ? input.reasons : ["No referral reasons."]),
  ].filter(Boolean).join("\n");
  await createCreditCheckNote(summary, input.dealId, companyIds);
  if (input.decision === "REFER") {
    await createCreditCheckReferralTask(input, companyIds, summary);
  }
  if (!companyIds.length) {
    throw new HubSpotAccountsError("The HubSpot deal is not associated with a company, so the company note could not be added.", 502);
  }
  return companyIds[0] ?? null;
}

export async function createHubSpotAlertTask(input: {
  companyId: string;
  ownerId: string | null;
  title: string;
  details: string;
}): Promise<string> {
  const associationTypeId = await getAssociationTypeId("tasks");
  const task = await requestHubSpot<{ id: string }>("POST", "/crm/v3/objects/tasks", {
    properties: {
      hs_timestamp: new Date().toISOString(),
      hs_task_subject: input.title.slice(0, 250),
      hs_task_body: input.details.slice(0, 3000),
      hs_task_status: "NOT_STARTED",
      hs_task_priority: "HIGH",
      ...(input.ownerId ? { hubspot_owner_id: input.ownerId } : {}),
    },
  });
  await requestHubSpot(
    "PUT",
    `/crm/v4/objects/tasks/${encodeURIComponent(task.id)}/associations/companies/${encodeURIComponent(input.companyId)}/${associationTypeId}`,
  );

  const noteAssociationTypeId = await getAssociationTypeId("notes");
  const note = await requestHubSpot<{ id: string }>("POST", "/crm/v3/objects/notes", {
    properties: {
      hs_timestamp: new Date().toISOString(),
      hs_note_body: input.details.slice(0, 3000),
    },
  });
  await requestHubSpot(
    "PUT",
    `/crm/v4/objects/notes/${encodeURIComponent(note.id)}/associations/companies/${encodeURIComponent(input.companyId)}/${noteAssociationTypeId}`,
  );
  return task.id;
}

export function hubSpotStatusFromError(error: unknown): number | null {
  return errorStatus(error);
}
