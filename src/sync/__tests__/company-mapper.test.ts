import { describe, expect, it } from 'vitest';

import {
  mapCompanyRole,
  mapTwentyCompany,
  normalizeDomain,
} from 'src/sync/company-mapper';

describe('normalizeDomain', () => {
  it('reads the host of links and bare domains', () => {
    expect(normalizeDomain('https://www.Acme.com/about?x=1')).toBe('acme.com');
    expect(normalizeDomain('acme.com')).toBe('acme.com');
    expect(normalizeDomain('acme.com:8080/path')).toBe('acme.com');
    expect(normalizeDomain('https://bücher.de')).toBe('xn--bcher-kva.de');
    expect(normalizeDomain('www.com')).toBe('www.com');
  });

  it('ignores what is not a public host name', () => {
    for (const raw of ['', '   ', null, undefined, 42, 'localhost', 'http://10.0.0.1', 'not a domain']) {
      expect(normalizeDomain(raw)).toBeNull();
    }
  });
});

describe('mapTwentyCompany', () => {
  it('maps the standard fields, with the revenue in units', () => {
    const mapped = mapTwentyCompany({
      id: 'c1',
      name: ' Acme ',
      domainName: {
        primaryLinkUrl: 'https://acme.com',
        secondaryLinks: [{ url: 'https://acme.fr' }, { url: 'https://www.acme.com' }, null],
      },
      address: {
        addressStreet1: '1 Main St',
        addressCity: 'Paris',
        addressPostcode: '75001',
        addressCountry: 'France',
      },
      annualRevenue: { amountMicros: '1500000000000', currencyCode: 'EUR' },
      employees: 42,
    });
    expect(mapped).toEqual({
      id: 'c1',
      label: 'Acme',
      company: {
        external_id: 'c1',
        name: 'Acme',
        address_line_1: '1 Main St',
        city: 'Paris',
        postcode: '75001',
        country: 'France',
        annual_revenue: 1_500_000,
        employee_count: 42,
      },
      domains: ['acme.com', 'acme.fr'],
    });
  });

  it('leaves out empty fields, so that a sync clears nothing', () => {
    expect(
      mapTwentyCompany({
        id: 'c1',
        name: 'Acme',
        domainName: { primaryLinkUrl: '', secondaryLinks: null },
        address: { addressStreet1: '', addressCity: null },
        annualRevenue: { amountMicros: null, currencyCode: '' },
        employees: null,
      }),
    ).toEqual({
      id: 'c1',
      label: 'Acme',
      company: { external_id: 'c1', name: 'Acme' },
      domains: [],
    });
  });

  it('labels a company without a name with its domain, and skips one with neither', () => {
    const domainName = { primaryLinkUrl: 'https://acme.com' };
    const mapped = mapTwentyCompany({ id: 'c1', name: '', domainName });
    expect(mapped?.label).toBe('acme.com');
    expect(mapped?.company).not.toHaveProperty('name');
    expect(mapTwentyCompany({ id: 'c1', name: '' })).toBeNull();
  });

  it('cuts texts to the length Notifuse accepts and drops impossible counts', () => {
    const mapped = mapTwentyCompany({
      id: 'c1',
      name: 'n'.repeat(300),
      address: { addressPostcode: '1'.repeat(30), addressCity: 'c'.repeat(150) },
      employees: -1,
    });
    expect(mapped?.company.name).toHaveLength(255);
    expect(mapped?.company.postcode).toHaveLength(20);
    expect(mapped?.company.city).toHaveLength(100);
    expect(mapped?.company).not.toHaveProperty('employee_count');
  });
});

describe('mapCompanyRole', () => {
  it('uses the job title, cut to the length of a role', () => {
    expect(mapCompanyRole({ jobTitle: ' CTO ' })).toBe('CTO');
    expect(mapCompanyRole({ jobTitle: 'x'.repeat(150) })).toHaveLength(100);
    expect(mapCompanyRole({ jobTitle: '' })).toBeUndefined();
    expect(mapCompanyRole({})).toBeUndefined();
  });
});
