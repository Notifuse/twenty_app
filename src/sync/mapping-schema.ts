export type SourceObject = 'person' | 'company';

export interface FieldSourceRef {
  object: SourceObject;
  /** Dot path on Twenty REST record, e.g. "name.firstName", "address.addressCountry", "customLang". */
  path: string;
}

export const NOTIFUSE_NATIVE_FIELDS = [
  'first_name',
  'last_name',
  'full_name',
  'job_title',
  'phone',
  'language',
  'timezone',
  'address_line_1',
  'address_line_2',
  'postcode',
  'state',
  'country',
  'tracking_opens_consent',
  'tracking_clicks_consent',
] as const;

export type NotifuseNativeField = (typeof NOTIFUSE_NATIVE_FIELDS)[number];

export const NOTIFUSE_SCALAR_CUSTOM_FIELDS = [
  'custom_string_1',
  'custom_string_2',
  'custom_string_3',
  'custom_string_4',
  'custom_string_5',
  'custom_number_1',
  'custom_number_2',
  'custom_number_3',
  'custom_number_4',
  'custom_number_5',
  'custom_datetime_1',
  'custom_datetime_2',
  'custom_datetime_3',
  'custom_datetime_4',
  'custom_datetime_5',
] as const;

export type NotifuseScalarCustomField =
  (typeof NOTIFUSE_SCALAR_CUSTOM_FIELDS)[number];

export const NOTIFUSE_JSON_SLOTS = [
  'custom_json_1',
  'custom_json_2',
  'custom_json_3',
  'custom_json_4',
  'custom_json_5',
] as const;

export type NotifuseJsonSlot = (typeof NOTIFUSE_JSON_SLOTS)[number];

export interface JsonAttributeMapping {
  key: string;
  source: FieldSourceRef;
}

export interface OpportunityAggregatesConfig {
  enabled: boolean;
  wonStages: string[];
  closedStages: string[];
  includeActiveCustomer: boolean;
  includeLastWonDealAt: boolean;
  includeWonDealsCount: boolean;
  includeWonDealsTotalAmount: boolean;
  includeOpenDealStage: boolean;
}

export interface FieldMappingConfig {
  version: 1;
  revision: number;
  native: Partial<Record<NotifuseNativeField, FieldSourceRef>>;
  scalarCustom: Partial<Record<NotifuseScalarCustomField, FieldSourceRef>>;
  jsonSlot: NotifuseJsonSlot | null;
  jsonAttributes: JsonAttributeMapping[];
  opportunities: OpportunityAggregatesConfig;
}

export const MAX_FIELD_MAPPING_BYTES = 4096;
export const MAX_JSON_ATTRIBUTES = 30;

const NATIVE_FIELD_SET = new Set<string>(NOTIFUSE_NATIVE_FIELDS);
const SCALAR_FIELD_SET = new Set<string>(NOTIFUSE_SCALAR_CUSTOM_FIELDS);
const JSON_SLOT_SET = new Set<string>(NOTIFUSE_JSON_SLOTS);
const VALID_PATH_REGEX = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,3}$/;
const VALID_JSON_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
export const FORBIDDEN_PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const DEFAULT_FIELD_MAPPING: FieldMappingConfig = {
  version: 1,
  revision: 1,
  native: {
    first_name: { object: 'person', path: 'name.firstName' },
    last_name: { object: 'person', path: 'name.lastName' },
    job_title: { object: 'person', path: 'jobTitle' },
    phone: { object: 'person', path: 'phones' },
    address_line_1: { object: 'company', path: 'address.addressStreet1' },
    address_line_2: { object: 'company', path: 'address.addressStreet2' },
    postcode: { object: 'company', path: 'address.addressPostcode' },
    state: { object: 'company', path: 'address.addressState' },
    country: { object: 'company', path: 'address.addressCountry' },
  },
  scalarCustom: {},
  jsonSlot: 'custom_json_1',
  jsonAttributes: [
    { key: 'company_name', source: { object: 'company', path: 'name' } },
    {
      key: 'city',
      source: { object: 'company', path: 'address.addressCity' },
    },
  ],
  opportunities: {
    enabled: true,
    wonStages: ['CUSTOMER', 'WON', 'CLOSED_WON'],
    closedStages: ['CUSTOMER', 'WON', 'CLOSED_WON', 'LOST', 'CLOSED_LOST'],
    includeActiveCustomer: true,
    includeLastWonDealAt: true,
    includeWonDealsCount: false,
    includeWonDealsTotalAmount: false,
    includeOpenDealStage: false,
  },
};

export type MappingValidationResult =
  | { ok: true; config: FieldMappingConfig }
  | { ok: false; error: string };

const validateSourceRef = (raw: unknown, label: string): FieldSourceRef | string => {
  if (!raw || typeof raw !== 'object') {
    return `${label}: source must be an object`;
  }
  const rec = raw as Record<string, unknown>;
  if (rec.object !== 'person' && rec.object !== 'company') {
    return `${label}: source.object must be "person" or "company"`;
  }
  if (typeof rec.path !== 'string' || !VALID_PATH_REGEX.test(rec.path.trim())) {
    return `${label}: invalid source.path`;
  }
  const trimmedPath = rec.path.trim();
  if (trimmedPath.split('.').some((segment) => FORBIDDEN_PROTOTYPE_KEYS.has(segment))) {
    return `${label}: forbidden prototype segment in source.path`;
  }
  return { object: rec.object, path: trimmedPath };
};

export const validateFieldMapping = (raw: unknown): MappingValidationResult => {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Mapping must be a JSON object' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    return { ok: false, error: 'Unsupported mapping version (expected 1)' };
  }

  const revision =
    typeof obj.revision === 'number' &&
    Number.isInteger(obj.revision) &&
    obj.revision >= 1
      ? obj.revision
      : 1;

  const native: Partial<Record<NotifuseNativeField, FieldSourceRef>> = {};
  if (obj.native !== undefined) {
    if (!obj.native || typeof obj.native !== 'object') {
      return { ok: false, error: 'native must be an object' };
    }
    for (const [key, val] of Object.entries(obj.native as Record<string, unknown>)) {
      if (val === undefined || val === null) continue;
      if (!NATIVE_FIELD_SET.has(key)) {
        return { ok: false, error: `Unknown native field: ${key}` };
      }
      const parsed = validateSourceRef(val, `native.${key}`);
      if (typeof parsed === 'string') return { ok: false, error: parsed };
      native[key as NotifuseNativeField] = parsed;
    }
  }

  const scalarCustom: Partial<Record<NotifuseScalarCustomField, FieldSourceRef>> = {};
  if (obj.scalarCustom !== undefined) {
    if (!obj.scalarCustom || typeof obj.scalarCustom !== 'object') {
      return { ok: false, error: 'scalarCustom must be an object' };
    }
    for (const [key, val] of Object.entries(
      obj.scalarCustom as Record<string, unknown>,
    )) {
      if (val === undefined || val === null) continue;
      if (!SCALAR_FIELD_SET.has(key)) {
        return { ok: false, error: `Unknown custom field: ${key}` };
      }
      const parsed = validateSourceRef(val, `scalarCustom.${key}`);
      if (typeof parsed === 'string') return { ok: false, error: parsed };
      scalarCustom[key as NotifuseScalarCustomField] = parsed;
    }
  }

  let jsonSlot: NotifuseJsonSlot | null = null;
  if (obj.jsonSlot !== null && obj.jsonSlot !== undefined) {
    if (typeof obj.jsonSlot !== 'string' || !JSON_SLOT_SET.has(obj.jsonSlot)) {
      return { ok: false, error: 'jsonSlot must be custom_json_1..5 or null' };
    }
    jsonSlot = obj.jsonSlot as NotifuseJsonSlot;
  }

  const jsonAttributes: JsonAttributeMapping[] = [];
  if (obj.jsonAttributes !== undefined) {
    if (!Array.isArray(obj.jsonAttributes)) {
      return { ok: false, error: 'jsonAttributes must be an array' };
    }
    if (obj.jsonAttributes.length > MAX_JSON_ATTRIBUTES) {
      return {
        ok: false,
        error: `jsonAttributes cannot exceed ${MAX_JSON_ATTRIBUTES} entries`,
      };
    }
    const seenKeys = new Set<string>();
    for (let idx = 0; idx < obj.jsonAttributes.length; idx += 1) {
      const entry = obj.jsonAttributes[idx];
      if (!entry || typeof entry !== 'object') {
        return { ok: false, error: `jsonAttributes[${idx}] must be an object` };
      }
      const entryObj = entry as Record<string, unknown>;
      if (
        typeof entryObj.key !== 'string' ||
        !VALID_JSON_KEY_REGEX.test(entryObj.key.trim()) ||
        FORBIDDEN_PROTOTYPE_KEYS.has(entryObj.key.trim())
      ) {
        return {
          ok: false,
          error: `jsonAttributes[${idx}].key is invalid`,
        };
      }
      const normalizedKey = entryObj.key.trim();
      if (seenKeys.has(normalizedKey)) {
        return {
          ok: false,
          error: `Duplicate JSON attribute key: ${normalizedKey}`,
        };
      }
      seenKeys.add(normalizedKey);
      const parsedSource = validateSourceRef(
        entryObj.source,
        `jsonAttributes[${idx}]`,
      );
      if (typeof parsedSource === 'string') {
        return { ok: false, error: parsedSource };
      }
      jsonAttributes.push({ key: normalizedKey, source: parsedSource });
    }
  }

  const rawOpp = (obj.opportunities ?? {}) as Record<string, unknown>;
  const normalizeStages = (val: unknown, fallback: string[]): string[] => {
    if (!Array.isArray(val)) return fallback;
    return Array.from(
      new Set(
        val
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    );
  };

  const opportunities: OpportunityAggregatesConfig = {
    enabled: Boolean(rawOpp.enabled),
    wonStages: normalizeStages(
      rawOpp.wonStages,
      DEFAULT_FIELD_MAPPING.opportunities.wonStages,
    ),
    closedStages: normalizeStages(
      rawOpp.closedStages,
      DEFAULT_FIELD_MAPPING.opportunities.closedStages,
    ),
    includeActiveCustomer: Boolean(rawOpp.includeActiveCustomer),
    includeLastWonDealAt: Boolean(rawOpp.includeLastWonDealAt),
    includeWonDealsCount: Boolean(rawOpp.includeWonDealsCount),
    includeWonDealsTotalAmount: Boolean(rawOpp.includeWonDealsTotalAmount),
    includeOpenDealStage: Boolean(rawOpp.includeOpenDealStage),
  };

  const normalized: FieldMappingConfig = {
    version: 1,
    revision,
    native,
    scalarCustom,
    jsonSlot,
    jsonAttributes,
    opportunities,
  };

  const serializedSize = new TextEncoder().encode(JSON.stringify(normalized)).length;
  if (serializedSize > MAX_FIELD_MAPPING_BYTES) {
    return {
      ok: false,
      error: `Mapping JSON exceeds maximum size of ${MAX_FIELD_MAPPING_BYTES} bytes (${serializedSize} bytes)`,
    };
  }

  return { ok: true, config: normalized };
};

export const parseFieldMappingJson = (
  raw: string | undefined,
): MappingValidationResult => {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) {
    return { ok: true, config: DEFAULT_FIELD_MAPPING };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'FIELD_MAPPING_JSON contains invalid JSON' };
  }
  return validateFieldMapping(parsed);
};

export interface MappedFieldsByObject {
  personFields: Set<string>;
  companyFields: Set<string>;
  usesCompany: boolean;
  usesOpportunities: boolean;
}

const topLevelField = (path: string): string => path.split('.')[0] ?? path;

export const getMappedFieldsByObject = (
  config: FieldMappingConfig,
): MappedFieldsByObject => {
  const personFields = new Set<string>(['id', 'emails', 'companyId', 'updatedAt']);
  const companyFields = new Set<string>(['id', 'updatedAt']);
  let usesCompany = false;

  const addRef = (ref: FieldSourceRef | undefined) => {
    if (!ref) return;
    const root = topLevelField(ref.path);
    if (ref.object === 'person') {
      personFields.add(root);
    } else {
      companyFields.add(root);
      usesCompany = true;
    }
  };

  for (const ref of Object.values(config.native)) {
    addRef(ref);
  }
  for (const ref of Object.values(config.scalarCustom)) {
    addRef(ref);
  }
  if (config.jsonSlot !== null) {
    for (const attr of config.jsonAttributes) {
      addRef(attr.source);
    }
  }

  const usesOpportunities =
    config.jsonSlot !== null &&
    config.opportunities.enabled &&
    (config.opportunities.includeActiveCustomer ||
      config.opportunities.includeLastWonDealAt ||
      config.opportunities.includeWonDealsCount ||
      config.opportunities.includeWonDealsTotalAmount ||
      config.opportunities.includeOpenDealStage);

  return {
    personFields,
    companyFields,
    usesCompany,
    usesOpportunities,
  };
};
