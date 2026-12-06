import { describe, expect, it } from 'vitest';

import {
  DEFAULT_FIELD_MAPPING,
  getMappedFieldsByObject,
  MAX_JSON_ATTRIBUTES,
  parseFieldMappingJson,
  validateFieldMapping,
} from 'src/sync/mapping-schema';

describe('mapping-schema', () => {
  it('returns default mapping when env is empty and uses company.address.addressCity (no person.city)', () => {
    const res = parseFieldMappingJson('');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.config).toEqual(DEFAULT_FIELD_MAPPING);
      expect(res.config.opportunities.wonStages).toContain('CUSTOMER');
      expect(
        res.config.jsonAttributes.some(
          (a) => a.source.object === 'person' && a.source.path === 'city',
        ),
      ).toBe(false);
    }
  });

  it('rejects malformed JSON and oversized configs strictly', () => {
    expect(parseFieldMappingJson('{broken').ok).toBe(false);
    expect(
      validateFieldMapping({
        ...DEFAULT_FIELD_MAPPING,
        jsonAttributes: Array.from({ length: MAX_JSON_ATTRIBUTES + 1 }, (_, i) => ({
          key: `k_${i}`,
          source: { object: 'person', path: 'jobTitle' },
        })),
      }).ok,
    ).toBe(false);
  });

  it('collects explicit mapped fields per object for REST projection and updatedFields filtering', () => {
    const fields = getMappedFieldsByObject({
      ...DEFAULT_FIELD_MAPPING,
      native: {
        ...DEFAULT_FIELD_MAPPING.native,
        language: { object: 'person', path: 'customLanguage' },
      },
    });
    expect(fields.personFields.has('customLanguage')).toBe(true);
    expect(fields.personFields.has('name')).toBe(true);
    expect(fields.companyFields.has('address')).toBe(true);
    expect(fields.usesCompany).toBe(true);
    expect(fields.usesOpportunities).toBe(true);
  });

  it('rejects __proto__, constructor, and prototype in source paths and jsonAttributes keys', () => {
    expect(
      validateFieldMapping({
        ...DEFAULT_FIELD_MAPPING,
        native: {
          first_name: { object: 'person', path: '__proto__.polluted' },
        },
      }).ok,
    ).toBe(false);

    expect(
      validateFieldMapping({
        ...DEFAULT_FIELD_MAPPING,
        native: {
          first_name: { object: 'person', path: 'name.constructor' },
        },
      }).ok,
    ).toBe(false);

    expect(
      validateFieldMapping({
        ...DEFAULT_FIELD_MAPPING,
        jsonAttributes: [
          { key: '__proto__', source: { object: 'person', path: 'jobTitle' } },
        ],
      }).ok,
    ).toBe(false);
  });
});
