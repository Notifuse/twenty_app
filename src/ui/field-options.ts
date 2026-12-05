import {
  type FieldMappingConfig,
  type FieldSourceRef,
  type SourceObject,
} from 'src/sync/mapping-schema';

export interface MetadataFieldNode {
  name: string;
  label: string;
  type: string;
  options?: unknown;
  isActive?: boolean;
  isSystem?: boolean;
}

export interface SelectOptionItem {
  value: string;
  label: string;
}

export interface StageOption {
  value: string;
  label: string;
}

export const UNMAPPED_VALUE = '__none__';

export const encodeSourceRef = (ref: FieldSourceRef | undefined): string =>
  ref ? `${ref.object}:${ref.path}` : UNMAPPED_VALUE;

export const decodeSourceRef = (encoded: string | null): FieldSourceRef | undefined => {
  if (!encoded || encoded === UNMAPPED_VALUE) return undefined;
  const colonIdx = encoded.indexOf(':');
  if (colonIdx <= 0) return undefined;
  const obj = encoded.slice(0, colonIdx);
  const path = encoded.slice(colonIdx + 1);
  if ((obj !== 'person' && obj !== 'company') || !path) return undefined;
  return { object: obj, path };
};

const MAPPABLE_SCALAR_TYPES = new Set([
  'TEXT',
  'SELECT',
  'MULTI_SELECT',
  'NUMBER',
  'NUMERIC',
  'BOOLEAN',
  'DATE',
  'DATE_TIME',
  'RATING',
  'ARRAY',
  'RICH_TEXT',
  'RAW_JSON',
]);

const SKIPPED_FIELD_NAMES = new Set([
  'id',
  'searchVector',
  'position',
  'createdBy',
  'updatedBy',
  'deletedAt',
  'avatarUrl',
  'emails',
]);

const expandFieldToOptions = (
  object: SourceObject,
  objectPrefix: string,
  field: MetadataFieldNode,
): SelectOptionItem[] => {
  if (field.isActive === false || field.isSystem === true) return [];
  if (SKIPPED_FIELD_NAMES.has(field.name)) return [];

  const mk = (path: string, suffixLabel?: string): SelectOptionItem => ({
    value: `${object}:${path}`,
    label: suffixLabel
      ? `${objectPrefix} · ${field.label} (${suffixLabel})`
      : `${objectPrefix} · ${field.label}`,
  });

  switch (field.type) {
    case 'FULL_NAME':
      return [
        mk(`${field.name}.firstName`, 'First name'),
        mk(`${field.name}.lastName`, 'Last name'),
        mk(field.name, 'Full name'),
      ];
    case 'PHONES':
      return [mk(field.name)];
    case 'ADDRESS':
      return [
        mk(`${field.name}.addressStreet1`, 'Street 1'),
        mk(`${field.name}.addressStreet2`, 'Street 2'),
        mk(`${field.name}.addressCity`, 'City'),
        mk(`${field.name}.addressPostcode`, 'Postcode'),
        mk(`${field.name}.addressState`, 'State'),
        mk(`${field.name}.addressCountry`, 'Country'),
      ];
    case 'LINKS':
      return [mk(`${field.name}.primaryLinkUrl`, 'URL')];
    case 'CURRENCY':
      return [
        mk(`${field.name}.amountMicros`, 'Amount'),
        mk(`${field.name}.currencyCode`, 'Currency'),
      ];
    default:
      if (MAPPABLE_SCALAR_TYPES.has(field.type)) {
        return [mk(field.name)];
      }
      return [];
  }
};

export const FALLBACK_SOURCE_OPTIONS: SelectOptionItem[] = [
  { value: 'person:name.firstName', label: 'Person · First name' },
  { value: 'person:name.lastName', label: 'Person · Last name' },
  { value: 'person:name', label: 'Person · Full name' },
  { value: 'person:jobTitle', label: 'Person · Job title' },
  { value: 'person:phones', label: 'Person · Phone' },
  { value: 'person:linkedinLink.primaryLinkUrl', label: 'Person · LinkedIn URL' },
  { value: 'company:name', label: 'Company · Name' },
  { value: 'company:domainName.primaryLinkUrl', label: 'Company · Domain' },
  { value: 'company:employees', label: 'Company · Employees' },
  { value: 'company:address.addressStreet1', label: 'Company · Address (Street 1)' },
  { value: 'company:address.addressStreet2', label: 'Company · Address (Street 2)' },
  { value: 'company:address.addressCity', label: 'Company · Address (City)' },
  { value: 'company:address.addressPostcode', label: 'Company · Address (Postcode)' },
  { value: 'company:address.addressState', label: 'Company · Address (State)' },
  { value: 'company:address.addressCountry', label: 'Company · Address (Country)' },
];

export const buildSourceFieldOptions = (
  personFields: MetadataFieldNode[],
  companyFields: MetadataFieldNode[],
  mapping: FieldMappingConfig,
  personLabel: string,
  companyLabel: string,
): SelectOptionItem[] => {
  const byValue = new Map<string, SelectOptionItem>();

  if (personFields.length === 0 && companyFields.length === 0) {
    for (const opt of FALLBACK_SOURCE_OPTIONS) {
      byValue.set(opt.value, opt);
    }
  } else {
    for (const field of personFields) {
      for (const opt of expandFieldToOptions('person', personLabel, field)) {
        byValue.set(opt.value, opt);
      }
    }
    for (const field of companyFields) {
      for (const opt of expandFieldToOptions('company', companyLabel, field)) {
        byValue.set(opt.value, opt);
      }
    }
  }

  // Ensure any already-configured field paths stay selectable even if renamed/custom.
  const ensureRef = (ref: FieldSourceRef | undefined) => {
    if (!ref) return;
    const val = encodeSourceRef(ref);
    if (!byValue.has(val)) {
      const prefix = ref.object === 'person' ? personLabel : companyLabel;
      byValue.set(val, { value: val, label: `${prefix} · ${ref.path}` });
    }
  };

  for (const ref of Object.values(mapping.native)) ensureRef(ref);
  for (const ref of Object.values(mapping.scalarCustom)) ensureRef(ref);
  for (const attr of mapping.jsonAttributes) ensureRef(attr.source);

  return Array.from(byValue.values());
};

export const FALLBACK_STAGE_OPTIONS: StageOption[] = [
  { value: 'NEW', label: 'New' },
  { value: 'SCREENING', label: 'Screening' },
  { value: 'MEETING', label: 'Meeting' },
  { value: 'PROPOSAL', label: 'Proposal' },
  { value: 'CUSTOMER', label: 'Customer' },
  { value: 'WON', label: 'Won' },
  { value: 'CLOSED_WON', label: 'Closed Won' },
  { value: 'LOST', label: 'Lost' },
  { value: 'CLOSED_LOST', label: 'Closed Lost' },
];

export const extractOpportunityStageOptions = (
  opportunityFields: MetadataFieldNode[],
  configuredStages: string[],
): StageOption[] => {
  const byValue = new Map<string, StageOption>();
  const stageField = opportunityFields.find((f) => f.name === 'stage');
  const rawOptions = Array.isArray(stageField?.options) ? stageField.options : [];

  if (rawOptions.length > 0) {
    for (const item of rawOptions) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.value === 'string' && rec.value.trim()) {
          const val = rec.value.trim();
          const lbl =
            typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : val;
          byValue.set(val, { value: val, label: lbl });
        }
      }
    }
  } else {
    for (const opt of FALLBACK_STAGE_OPTIONS) {
      byValue.set(opt.value, opt);
    }
  }

  for (const stage of configuredStages) {
    if (!byValue.has(stage)) {
      byValue.set(stage, { value: stage, label: stage });
    }
  }

  return Array.from(byValue.values());
};
