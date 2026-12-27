import { describe, expect, it } from 'vitest';

import {
  mapPersonToNotifuseContact,
  normalizeAndValidateEmail,
  truncateUnicode,
} from 'src/sync/contact-mapper';
import {
  DEFAULT_FIELD_MAPPING,
  type FieldMappingConfig,
} from 'src/sync/mapping-schema';

describe('normalizeAndValidateEmail', () => {
  it('normalizes valid emails and rejects emails over 254 bytes without truncating', () => {
    expect(normalizeAndValidateEmail('  Alice@Example.COM ')).toBe('alice@example.com');
    expect(normalizeAndValidateEmail('not-an-email')).toBeNull();
    const tooLong = `${'a'.repeat(245)}@example.com`;
    expect(tooLong.length).toBeGreaterThan(254);
    expect(normalizeAndValidateEmail(tooLong)).toBeNull();
  });
});

describe('mapPersonToNotifuseContact', () => {
  it('sends the amount of a currency field in units, whichever way it is mapped', () => {
    for (const path of ['annualRevenue', 'annualRevenue.amountMicros']) {
      const contact = mapPersonToNotifuseContact(
        { id: 'p1', emails: { primaryEmail: 'a@acme.com' } },
        { id: 'c1', annualRevenue: { amountMicros: 1_500_000_000_000, currencyCode: 'EUR' } },
        [],
        {
          ...DEFAULT_FIELD_MAPPING,
          scalarCustom: { custom_number_1: { object: 'company', path } },
        },
      );
      expect(contact?.custom_number_1, path).toBe(1_500_000);
    }
  });

  it('sends no amount for an empty currency field, and keeps a real zero', () => {
    const amountFor = (amountMicros: unknown, path: string) =>
      mapPersonToNotifuseContact(
        { id: 'p1', emails: { primaryEmail: 'a@acme.com' } },
        { id: 'c1', annualRevenue: { amountMicros, currencyCode: 'EUR' } },
        [],
        {
          ...DEFAULT_FIELD_MAPPING,
          scalarCustom: { custom_number_1: { object: 'company', path } },
        },
      )?.custom_number_1;
    for (const path of ['annualRevenue', 'annualRevenue.amountMicros']) {
      expect(amountFor(null, path), path).toBeUndefined();
      expect(amountFor('', path), path).toBeUndefined();
      expect(amountFor(0, path), path).toBe(0);
    }
  });

  it('maps native profile fields (including language, timezone, address, consent), custom fields, and opportunities', () => {
    const config: FieldMappingConfig = {
      ...DEFAULT_FIELD_MAPPING,
      native: {
        ...DEFAULT_FIELD_MAPPING.native,
        language: { object: 'person', path: 'preferredLanguage' },
        timezone: { object: 'person', path: 'tz' },
        tracking_opens_consent: { object: 'person', path: 'opensConsent' },
        tracking_clicks_consent: { object: 'person', path: 'clicksConsent' },
      },
      scalarCustom: {
        custom_number_1: { object: 'company', path: 'employees' },
        custom_datetime_1: { object: 'person', path: 'signedUpAt' },
      },
      opportunities: {
        enabled: true,
        wonStages: ['CUSTOMER'],
        closedStages: ['CUSTOMER', 'LOST'],
        includeActiveCustomer: true,
        includeLastWonDealAt: true,
        includeWonDealsCount: true,
        includeWonDealsTotalAmount: true,
        includeOpenDealStage: true,
      },
    };

    const contact = mapPersonToNotifuseContact(
      {
        id: 'person-1',
        emails: { primaryEmail: 'Marie@Acme.FR' },
        name: { firstName: 'Marie', lastName: 'Laurent' },
        jobTitle: 'VP Marketing',
        phones: { primaryPhoneCallingCode: '+33', primaryPhoneNumber: '612345678' },
        preferredLanguage: 'fr',
        tz: 'Europe/Paris',
        opensConsent: true,
        clicksConsent: 'denied',
        signedUpAt: '2026-11-01T12:00:00Z',
      },
      {
        id: 'company-1',
        name: 'Acme Hotels',
        employees: 0,
        address: {
          addressStreet1: '10 Rue de la Paix',
          addressStreet2: 'Bâtiment B',
          addressCity: 'Paris',
          addressPostcode: '7500212345678901234567890', // > 20 chars -> truncated
          addressState: 'Île-de-France',
          addressCountry: 'FR',
        },
      },
      [
        {
          id: 'opp-1',
          stage: 'CUSTOMER',
          closeDate: '2026-10-01T00:00:00Z',
          amount: { amountMicros: 5_000_000_000 },
        },
        {
          id: 'opp-1', // duplicate -> deduped
          stage: 'CUSTOMER',
          closeDate: '2026-10-01T00:00:00Z',
          amount: { amountMicros: 5_000_000_000 },
        },
        {
          id: 'opp-2',
          stage: 'PROPOSAL',
          updatedAt: '2026-12-01T00:00:00Z',
        },
      ],
      config,
    );

    expect(contact).toEqual({
      email: 'marie@acme.fr',
      external_id: 'person-1',
      first_name: 'Marie',
      last_name: 'Laurent',
      job_title: 'VP Marketing',
      phone: '+33612345678',
      language: 'fr',
      timezone: 'Europe/Paris',
      tracking_opens_consent: 'granted',
      tracking_clicks_consent: 'denied',
      address_line_1: '10 Rue de la Paix',
      address_line_2: 'Bâtiment B',
      postcode: '75002123456789012345',
      state: 'Île-de-France',
      country: 'FR',
      custom_number_1: 0,
      custom_datetime_1: '2026-11-01T12:00:00.000Z',
      custom_json_1: {
        company_name: 'Acme Hotels',
        city: 'Paris',
        active_customer: true,
        last_won_deal_at: '2026-10-01T00:00:00.000Z',
        won_deals_count: 1,
        won_deals_total_amount: 5000,
        open_deal_stage: 'PROPOSAL',
      },
    });
  });

  it('omits invalid timezone, omits empty native fields, and ALWAYS emits {} for emptied custom_json slot', () => {
    const config: FieldMappingConfig = {
      ...DEFAULT_FIELD_MAPPING,
      native: {
        timezone: { object: 'person', path: 'tz' },
        first_name: { object: 'person', path: 'name.firstName' },
      },
      opportunities: {
        ...DEFAULT_FIELD_MAPPING.opportunities,
        enabled: false,
      },
    };

    const contact = mapPersonToNotifuseContact(
      {
        id: 'person-2',
        emails: { primaryEmail: 'empty@acme.fr' },
        name: { firstName: '' },
        tz: 'Not/A_Real_Timezone',
      },
      null,
      [],
      config,
    );

    expect(contact).toEqual({
      email: 'empty@acme.fr',
      external_id: 'person-2',
      custom_json_1: {},
    });
    expect(truncateUnicode('é😀abc', 3)).toBe('é😀a');
  });

  it('ignores inherited Object.prototype properties and blocks prototype-polluting keys', () => {
    const mapped = mapPersonToNotifuseContact(
      {
        id: 'person-proto',
        emails: { primaryEmail: 'proto@acme.fr' },
        name: { firstName: 'Clara' },
      },
      null,
      [],
      {
        ...DEFAULT_FIELD_MAPPING,
        native: {
          first_name: { object: 'person', path: 'toString' },
          last_name: { object: 'person', path: 'name.__proto__' },
        },
        scalarCustom: {},
        jsonSlot: 'custom_json_1',
        jsonAttributes: [
          { key: '__proto__', source: { object: 'person', path: 'name.firstName' } },
          { key: 'safe_key', source: { object: 'person', path: 'name.firstName' } },
        ],
        opportunities: { ...DEFAULT_FIELD_MAPPING.opportunities, enabled: false },
      },
    );

    expect(mapped).toEqual({
      email: 'proto@acme.fr',
      external_id: 'person-proto',
      custom_json_1: { safe_key: 'Clara' },
    });
  });
});
