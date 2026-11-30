export type CompanySearchItem = {
  title?: string;
  company_number?: string;
  company_status?: string;
  company_type?: string;
  date_of_creation?: string;
  address_snippet?: string;
};

export type CompanyProfile = {
  company_name?: string;
  company_number?: string;
  company_status?: string;
  company_status_detail?: string;
  company_type?: string;
  date_of_creation?: string;
  jurisdiction?: string;
  sic_codes?: string[];
  accounts?: {
    accounting_reference_date?: { day?: string; month?: string };
    last_accounts?: {
      made_up_to?: string;
      period_start_on?: string;
      period_end_on?: string;
      type?: string;
      overdue?: boolean;
    };
    next_due?: string;
    next_made_up_to?: string;
    overdue?: boolean;
  };
  confirmation_statement?: {
    last_made_up_to?: string;
    next_due?: string;
    next_made_up_to?: string;
    overdue?: boolean;
  };
  registered_office_address?: Record<string, string | undefined>;
  has_charges?: boolean;
  has_insolvency_history?: boolean;
};

export type CompanyOfficer = {
  name?: string;
  officer_role?: string;
  appointed_on?: string;
  resigned_on?: string;
  nationality?: string;
  occupation?: string;
};

export type CompanyFiling = {
  category?: string;
  date?: string;
  description?: string;
  type?: string;
  action_date?: string;
};

export type CompaniesHouseSearchMatch = {
  companyNumber: string;
  companyName: string;
  companyStatus: string | null;
  companyType: string | null;
  incorporatedOn: string | null;
  address: string | null;
};

export type CompaniesHouseCompany = {
  companyNumber: string;
  companyName: string;
  companyStatus: string | null;
  statusDetail: string | null;
  companyType: string | null;
  incorporatedOn: string | null;
  jurisdiction: string | null;
  registeredOfficeAddress: string[];
  sicCodes: string[];
  accounts: {
    lastMadeUpTo: string | null;
    nextDue: string | null;
    nextMadeUpTo: string | null;
    overdue: boolean;
    accountingReferenceDate: string | null;
  };
  confirmationStatement: {
    lastMadeUpTo: string | null;
    nextDue: string | null;
    overdue: boolean;
  };
  hasCharges: boolean;
  hasInsolvencyHistory: boolean;
  officers: Array<{
    name: string;
    role: string;
    appointedOn: string | null;
    resignedOn: string | null;
    nationality: string | null;
    occupation: string | null;
  }>;
  filings: Array<{
    category: string;
    date: string;
    description: string;
    type: string | null;
    actionDate: string | null;
  }>;
  source: "Companies House";
  checkedAt: string;
};

export function isValidCompaniesHouseNumber(companyNumber: string): boolean {
  return /^[A-Z0-9]{1,10}$/i.test(companyNumber.trim());
}

export function companiesHouseBasicAuthorization(apiKey: string): string {
  return `Basic ${Buffer.from(`${apiKey}:`).toString("base64")}`;
}

export function mapCompaniesHouseSearchItems(items: CompanySearchItem[]): CompaniesHouseSearchMatch[] {
  return items.flatMap(item => {
    const companyNumber = item.company_number?.trim();
    const companyName = item.title?.trim();
    if (!companyNumber || !companyName) return [];
    return [{
      companyNumber,
      companyName,
      companyStatus: item.company_status ?? null,
      companyType: item.company_type ?? null,
      incorporatedOn: item.date_of_creation ?? null,
      address: item.address_snippet?.trim() || null,
    }];
  });
}

function displayAddress(address: Record<string, string | undefined> | undefined): string[] {
  if (!address) return [];
  return [
    address.po_box,
    address.premises,
    address.address_line_1,
    address.address_line_2,
    address.locality,
    address.region,
    address.postal_code,
    address.country,
  ].map(value => value?.trim()).filter((value): value is string => Boolean(value));
}

export function mapCompaniesHouseCompany(
  profile: CompanyProfile,
  officers: CompanyOfficer[],
  filings: CompanyFiling[],
  checkedAt = new Date().toISOString(),
  companyNumberFallback = "",
): CompaniesHouseCompany {
  const lastAccounts = profile.accounts?.last_accounts;
  const accountingDate = profile.accounts?.accounting_reference_date;
  return {
    companyNumber: profile.company_number ?? companyNumberFallback,
    companyName: profile.company_name ?? "Unknown company",
    companyStatus: profile.company_status ?? null,
    statusDetail: profile.company_status_detail ?? null,
    companyType: profile.company_type ?? null,
    incorporatedOn: profile.date_of_creation ?? null,
    jurisdiction: profile.jurisdiction ?? null,
    registeredOfficeAddress: displayAddress(profile.registered_office_address),
    sicCodes: profile.sic_codes ?? [],
    accounts: {
      lastMadeUpTo: lastAccounts?.made_up_to ?? null,
      nextDue: profile.accounts?.next_due ?? null,
      nextMadeUpTo: profile.accounts?.next_made_up_to ?? null,
      overdue: profile.accounts?.overdue ?? Boolean(lastAccounts?.overdue),
      accountingReferenceDate: accountingDate?.day && accountingDate.month
        ? `${accountingDate.day}/${accountingDate.month}`
        : null,
    },
    confirmationStatement: {
      lastMadeUpTo: profile.confirmation_statement?.last_made_up_to ?? null,
      nextDue: profile.confirmation_statement?.next_due ?? null,
      overdue: profile.confirmation_statement?.overdue ?? false,
    },
    hasCharges: profile.has_charges ?? false,
    hasInsolvencyHistory: profile.has_insolvency_history ?? false,
    officers: officers
      .filter((officer): officer is CompanyOfficer & { name: string; officer_role: string } =>
        Boolean(officer.name?.trim() && officer.officer_role?.trim()))
      .map(officer => ({
        name: officer.name.trim(),
        role: officer.officer_role.trim(),
        appointedOn: officer.appointed_on ?? null,
        resignedOn: officer.resigned_on ?? null,
        nationality: officer.nationality ?? null,
        occupation: officer.occupation ?? null,
      })),
    filings: filings
      .filter((filing): filing is CompanyFiling & { date: string; description: string; category: string } =>
        Boolean(filing.date && filing.description && filing.category))
      .map(filing => ({
        category: filing.category,
        date: filing.date,
        description: filing.description,
        type: filing.type ?? null,
        actionDate: filing.action_date ?? null,
      })),
    source: "Companies House",
    checkedAt,
  };
}
