import {
  type NotifuseContactInput,
  type NotifuseTrackingConsent,
} from 'src/notifuse/types';
import {
  FORBIDDEN_PROTOTYPE_KEYS,
  type FieldMappingConfig,
  type FieldSourceRef,
  type NotifuseNativeField,
  type NotifuseScalarCustomField,
} from 'src/sync/mapping-schema';

export type TwentyRecordMap = Record<string, unknown>;

export interface TwentyOpportunityRecord {
  id: string;
  stage?: string | null;
  closeDate?: string | null;
  updatedAt?: string | null;
  amount?: {
    amountMicros?: number | string | null;
    currencyCode?: string | null;
  } | null;
  pointOfContactId?: string | null;
  companyId?: string | null;
}

const MAX_EMAIL_BYTES = 254;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PROFILE_VARCHAR_LIMITS: Record<string, number> = {
  external_id: 255,
  timezone: 50,
  language: 50,
  first_name: 255,
  last_name: 255,
  full_name: 255,
  phone: 50,
  address_line_1: 255,
  address_line_2: 255,
  country: 100,
  postcode: 20,
  state: 100,
  job_title: 255,
  custom_string_1: 255,
  custom_string_2: 255,
  custom_string_3: 255,
  custom_string_4: 255,
  custom_string_5: 255,
};

export const truncateUnicode = (value: string, maxChars: number): string => {
  const chars = Array.from(value);
  return chars.length <= maxChars ? value : chars.slice(0, maxChars).join('');
};

export const normalizeAndValidateEmail = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (Buffer.byteLength(normalized, 'utf8') > MAX_EMAIL_BYTES) return null;
  if (!EMAIL_REGEX.test(normalized)) return null;
  return normalized;
};

export const isValidIanaTimezone = (value: string): boolean => {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

const getByDotPath = (
  obj: TwentyRecordMap | null | undefined,
  path: string,
): unknown => {
  if (!obj) return undefined;
  const segments = path.split('.');
  let current: unknown = obj;
  for (const segment of segments) {
    if (
      current === null ||
      current === undefined ||
      typeof current !== 'object' ||
      FORBIDDEN_PROTOTYPE_KEYS.has(segment) ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
};

const extractPhoneString = (value: unknown): string | undefined => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const rec = value as Record<string, unknown>;
  const num =
    typeof rec.primaryPhoneNumber === 'string'
      ? rec.primaryPhoneNumber.trim()
      : '';
  if (!num) return undefined;
  const code =
    typeof rec.primaryPhoneCallingCode === 'string'
      ? rec.primaryPhoneCallingCode.trim()
      : '';
  if (!code || num.startsWith('+')) {
    return num;
  }
  const normalizedCode = code.startsWith('+') ? code : `+${code}`;
  return `${normalizedCode}${num}`;
};

const extractCompositeValue = (value: unknown): unknown => {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const rec = value as Record<string, unknown>;
  // Twenty composite types
  if ('amountMicros' in rec) {
    // An empty amount is no amount: Number() would read it as zero.
    const rawMicros =
      rec.amountMicros === null || rec.amountMicros === ''
        ? Number.NaN
        : Number(rec.amountMicros);
    if (Number.isFinite(rawMicros)) {
      return rawMicros / 1_000_000;
    }
    return undefined;
  }
  if ('primaryPhoneNumber' in rec) {
    return extractPhoneString(rec);
  }
  if ('primaryLinkUrl' in rec) {
    return typeof rec.primaryLinkUrl === 'string' && rec.primaryLinkUrl.trim()
      ? rec.primaryLinkUrl.trim()
      : undefined;
  }
  if ('primaryEmail' in rec) {
    return typeof rec.primaryEmail === 'string' && rec.primaryEmail.trim()
      ? rec.primaryEmail.trim()
      : undefined;
  }
  if ('firstName' in rec || 'lastName' in rec) {
    const joined = `${typeof rec.firstName === 'string' ? rec.firstName.trim() : ''} ${
      typeof rec.lastName === 'string' ? rec.lastName.trim() : ''
    }`.trim();
    return joined || undefined;
  }
  if ('markdown' in rec && typeof rec.markdown === 'string') {
    return rec.markdown.trim() || undefined;
  }
  return value;
};

const resolveSourceValue = (
  ref: FieldSourceRef,
  person: TwentyRecordMap,
  company: TwentyRecordMap | null | undefined,
): unknown => {
  const sourceRecord = ref.object === 'person' ? person : company;
  const raw = getByDotPath(sourceRecord, ref.path);
  if (ref.path.endsWith('.amountMicros')) {
    // The "Amount" choice of a currency field points at the micros themselves.
    return extractCompositeValue({ amountMicros: raw ?? undefined });
  }
  return extractCompositeValue(raw);
};

const toNonEmptyString = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '')))
      .filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : undefined;
  }
  return undefined;
};

const toNumberValue = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const toRfc3339String = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const trimmed = value.trim();
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
};

const toTrackingConsent = (value: unknown): NotifuseTrackingConsent | undefined => {
  if (value === true) return 'granted';
  if (value === false) return 'denied';
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'granted' || lower === 'true' || lower === 'yes') {
      return 'granted';
    }
    if (lower === 'denied' || lower === 'false' || lower === 'no') {
      return 'denied';
    }
  }
  return undefined;
};

const toJsonAttributeValue = (value: unknown): unknown => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (Array.isArray(value)) {
    const cleaned = value
      .map((item) => toJsonAttributeValue(item))
      .filter((item) => item !== undefined);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  return undefined;
};

const opportunitySortKey = (opp: TwentyOpportunityRecord): number => {
  const dateStr = opp.closeDate ?? opp.updatedAt ?? '';
  const ts = dateStr ? Date.parse(dateStr) : Number.NaN;
  return Number.isFinite(ts) ? ts : 0;
};

const computeOpportunityAggregates = (
  opportunities: TwentyOpportunityRecord[],
  config: FieldMappingConfig['opportunities'],
): Record<string, unknown> => {
  if (!config.enabled) return {};

  const dedupedMap = new Map<string, TwentyOpportunityRecord>();
  for (const opp of opportunities) {
    if (opp?.id) {
      dedupedMap.set(opp.id, opp);
    }
  }

  const sorted = Array.from(dedupedMap.values()).sort((a, b) => {
    const diff = opportunitySortKey(b) - opportunitySortKey(a);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });

  const wonSet = new Set(config.wonStages);
  const closedSet = new Set([...config.wonStages, ...config.closedStages]);

  const wonDeals = sorted.filter((opp) => opp.stage && wonSet.has(opp.stage));
  const openDeals = sorted.filter(
    (opp) => opp.stage && !closedSet.has(opp.stage),
  );

  const result: Record<string, unknown> = {};

  if (config.includeActiveCustomer) {
    result.active_customer = wonDeals.length > 0;
  }

  if (config.includeLastWonDealAt && wonDeals.length > 0) {
    const latestWon = wonDeals[0];
    const iso = toRfc3339String(latestWon?.closeDate ?? latestWon?.updatedAt);
    if (iso) {
      result.last_won_deal_at = iso;
    }
  }

  if (config.includeWonDealsCount) {
    result.won_deals_count = wonDeals.length;
  }

  if (config.includeWonDealsTotalAmount) {
    let total = 0;
    for (const deal of wonDeals) {
      const micros = Number(deal.amount?.amountMicros);
      if (Number.isFinite(micros)) {
        total += micros / 1_000_000;
      }
    }
    result.won_deals_total_amount = Math.round(total * 100) / 100;
  }

  if (config.includeOpenDealStage && openDeals.length > 0) {
    const stage = openDeals[0]?.stage;
    if (stage) {
      result.open_deal_stage = stage;
    }
  }

  return result;
};

export const mapPersonToNotifuseContact = (
  person: TwentyRecordMap,
  company: TwentyRecordMap | null | undefined,
  opportunities: TwentyOpportunityRecord[],
  config: FieldMappingConfig,
): NotifuseContactInput | null => {
  const email = normalizeAndValidateEmail(
    getByDotPath(person, 'emails.primaryEmail'),
  );
  if (!email) {
    return null;
  }

  const contact: NotifuseContactInput = { email };

  if (typeof person.id === 'string' && person.id.trim()) {
    contact.external_id = truncateUnicode(person.id.trim(), 255);
  }

  // Native profile & consent fields
  for (const [fieldName, sourceRef] of Object.entries(config.native) as Array<
    [NotifuseNativeField, FieldSourceRef | undefined]
  >) {
    if (!sourceRef) continue;
    const rawValue = resolveSourceValue(sourceRef, person, company);

    if (
      fieldName === 'tracking_opens_consent' ||
      fieldName === 'tracking_clicks_consent'
    ) {
      const consent = toTrackingConsent(rawValue);
      if (consent) {
        contact[fieldName] = consent;
      }
      continue;
    }

    const strValue =
      fieldName === 'phone'
        ? extractPhoneString(rawValue)
        : toNonEmptyString(rawValue);
    if (!strValue) continue;

    if (fieldName === 'timezone' && !isValidIanaTimezone(strValue)) {
      continue;
    }

    const maxLen = PROFILE_VARCHAR_LIMITS[fieldName] ?? 255;
    contact[fieldName] = truncateUnicode(strValue, maxLen);
  }

  // Scalar custom fields
  for (const [fieldName, sourceRef] of Object.entries(
    config.scalarCustom,
  ) as Array<[NotifuseScalarCustomField, FieldSourceRef | undefined]>) {
    if (!sourceRef) continue;
    const rawValue = resolveSourceValue(sourceRef, person, company);

    if (fieldName.startsWith('custom_string_')) {
      const strValue = toNonEmptyString(rawValue);
      if (strValue) {
        (contact as unknown as Record<string, unknown>)[fieldName] =
          truncateUnicode(strValue, 255);
      }
    } else if (fieldName.startsWith('custom_number_')) {
      const numValue = toNumberValue(rawValue);
      if (numValue !== undefined) {
        (contact as unknown as Record<string, unknown>)[fieldName] = numValue;
      }
    } else if (fieldName.startsWith('custom_datetime_')) {
      const isoValue = toRfc3339String(rawValue);
      if (isoValue) {
        (contact as unknown as Record<string, unknown>)[fieldName] = isoValue;
      }
    }
  }

  // Dedicated JSON slot (always sent, including {}, so stale keys are purged)
  if (config.jsonSlot !== null) {
    const jsonObj: Record<string, unknown> = {};

    for (const attr of config.jsonAttributes) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(attr.key)) continue;
      const rawValue = resolveSourceValue(attr.source, person, company);
      const jsonVal = toJsonAttributeValue(rawValue);
      if (jsonVal !== undefined) {
        Object.defineProperty(jsonObj, attr.key, {
          value: jsonVal,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }

    const oppAggregates = computeOpportunityAggregates(
      opportunities,
      config.opportunities,
    );
    Object.assign(jsonObj, oppAggregates);

    contact[config.jsonSlot] = jsonObj;
  }

  return contact;
};
