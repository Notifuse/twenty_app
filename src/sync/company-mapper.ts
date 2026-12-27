import { type NotifuseCompanyInput } from 'src/notifuse/types';
import { truncateUnicode, type TwentyRecordMap } from 'src/sync/contact-mapper';

/** Twenty Company fields the company sync reads: a change to any other field is ignored. */
export const COMPANY_SYNC_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'domainName',
  'address',
  'annualRevenue',
  'employees',
]);

export const MAX_DOMAINS_PER_COMPANY = 100;
export const MAX_COMPANY_ROLE_LENGTH = 100;
const MAX_EMPLOYEE_COUNT = 2_147_483_647;

export interface MappedCompany {
  id: string;
  /** What to call the company: its name, or its domain when Twenty has no name. */
  label: string;
  /** The fields filled in Twenty, without the domains, which follow their own rules. */
  company: NotifuseCompanyInput & { external_id: string };
  domains: string[];
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asText = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

/** The host of a URL or a bare domain, in the form Notifuse stores it, or null. */
export const normalizeDomain = (raw: unknown): string | null => {
  const text = asText(raw);
  if (!text) return null;
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`)
      .hostname;
  } catch {
    return null;
  }
  host = host.toLowerCase().replace(/\.$/, '');
  while (host.startsWith('www.') && host.slice(4).includes('.')) {
    host = host.slice(4);
  }
  return host.includes('.') && !/^[\d.]+$/.test(host) ? host : null;
};

const readDomains = (raw: unknown): string[] => {
  const links = asRecord(raw);
  const secondary = Array.isArray(links.secondaryLinks) ? links.secondaryLinks : [];
  const urls = [links.primaryLinkUrl, ...secondary.map((link) => asRecord(link).url)];
  const domains = urls
    .map(normalizeDomain)
    .filter((domain): domain is string => domain !== null);
  return Array.from(new Set(domains)).slice(0, MAX_DOMAINS_PER_COMPANY);
};

const toFiniteNumber = (value: unknown): number | undefined => {
  if (value === null || value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

/**
 * Maps a Twenty Company to a Notifuse company. Like the contact mapping, it leaves out the
 * empty fields, so a sync never clears a value in Notifuse. Null when nothing can name it.
 */
export const mapTwentyCompany = (record: TwentyRecordMap): MappedCompany | null => {
  const id = asText(record.id);
  if (!id) return null;

  const domains = readDomains(record.domainName);
  const name = truncateUnicode(asText(record.name), 255);
  const label = name || domains[0];
  if (!label) return null;

  const company: MappedCompany['company'] = {
    external_id: id,
    ...(name ? { name } : {}),
  };

  const address = asRecord(record.address);
  const setText = (
    field:
      | 'address_line_1'
      | 'address_line_2'
      | 'postcode'
      | 'city'
      | 'state'
      | 'country',
    value: unknown,
    maxLength: number,
  ) => {
    const text = asText(value);
    if (text) company[field] = truncateUnicode(text, maxLength);
  };
  setText('address_line_1', address.addressStreet1, 255);
  setText('address_line_2', address.addressStreet2, 255);
  setText('postcode', address.addressPostcode, 20);
  setText('city', address.addressCity, 100);
  setText('state', address.addressState, 100);
  setText('country', address.addressCountry, 100);

  const revenueMicros = toFiniteNumber(asRecord(record.annualRevenue).amountMicros);
  if (revenueMicros !== undefined) {
    company.annual_revenue = revenueMicros / 1_000_000;
  }

  // Recent Twenty workspaces have no `employees` field: it is only sent when it exists.
  const employees = toFiniteNumber(record.employees);
  if (employees !== undefined && employees >= 0 && employees <= MAX_EMPLOYEE_COUNT) {
    company.employee_count = Math.trunc(employees);
  }

  return { id, label, company, domains };
};

export const mapCompanyRole = (person: TwentyRecordMap): string | undefined => {
  const role = truncateUnicode(asText(person.jobTitle), MAX_COMPANY_ROLE_LENGTH).trim();
  return role || undefined;
};
