import { describe, expect, it, vi } from 'vitest';

import { NotifuseApiError } from 'src/notifuse/client';
import { checkCompanySupport, syncCompanyRecords } from 'src/sync/company-sync';
import { createFakeNotifuse } from 'src/sync/__tests__/fake-notifuse';

const twentyCompany = (id: string, name: string, domain?: string, extra = {}) => ({
  id,
  name,
  domainName: { primaryLinkUrl: domain ? `https://${domain}` : '', secondaryLinks: [] },
  ...extra,
});

describe('syncCompanyRecords', () => {
  it('creates a company, then updates it without touching domains added in Notifuse', async () => {
    const notifuse = createFakeNotifuse();
    const first = await syncCompanyRecords(
      [twentyCompany('c1', 'Acme', 'acme.com')],
      notifuse.client,
    );
    expect(first).toMatchObject({ failed: 0, issues: [] });
    expect(first.accepted).toEqual(new Set(['c1']));

    notifuse.companies[0]!.domains.push('acme.io');
    await syncCompanyRecords([twentyCompany('c1', 'Acme Inc', 'acme.fr')], notifuse.client);

    expect(notifuse.companies).toHaveLength(1);
    expect(notifuse.companies[0]).toMatchObject({
      external_id: 'c1',
      name: 'Acme Inc',
      domains: ['acme.com', 'acme.io', 'acme.fr'],
    });
  });

  it('does not send the domains when Notifuse has them all', async () => {
    const notifuse = createFakeNotifuse();
    const record = twentyCompany('c1', 'Acme', 'acme.com');
    await syncCompanyRecords([record], notifuse.client);
    await syncCompanyRecords([record], notifuse.client);
    const sent = notifuse.calls.filter((call) => call.route === 'companies.import');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.companies).toEqual([{ external_id: 'c1', name: 'Acme' }]);
  });

  it('takes over a company created by hand with the same domain', async () => {
    const notifuse = createFakeNotifuse();
    const manual = notifuse.addCompany({ name: 'acme', domains: ['acme.com', 'acme.io'] });
    const res = await syncCompanyRecords(
      [twentyCompany('c1', 'Acme', 'acme.com')],
      notifuse.client,
    );
    expect(res.issues).toEqual([]);
    expect(notifuse.companies).toEqual([
      { id: manual.id, external_id: 'c1', name: 'Acme', domains: ['acme.com', 'acme.io'] },
    ]);
  });

  it('leaves the domain to the company of another record, and reports it', async () => {
    const notifuse = createFakeNotifuse();
    notifuse.addCompany({ name: 'Other', external_id: 'erp-9', domains: ['acme.com'] });
    const res = await syncCompanyRecords(
      [twentyCompany('c1', 'Acme', 'acme.com')],
      notifuse.client,
    );
    expect(res.accepted).toEqual(new Set(['c1']));
    expect(res.issues).toEqual([
      { kind: 'company', id: 'c1', label: 'Acme', code: 'company_domain_skipped', detail: 'acme.com' },
    ]);
    expect(notifuse.companies).toMatchObject([
      { external_id: 'erp-9', name: 'Other', domains: ['acme.com'] },
      { external_id: 'c1', name: 'Acme', domains: [] },
    ]);
  });

  it('gives a domain shared by two records of the same batch to one of them only', async () => {
    const notifuse = createFakeNotifuse();
    const res = await syncCompanyRecords(
      [twentyCompany('c1', 'Acme', 'acme.com'), twentyCompany('c2', 'Acme Labs', 'acme.com')],
      notifuse.client,
    );
    expect(res.accepted).toEqual(new Set(['c1', 'c2']));
    expect(res.issues.map((issue) => issue.code)).toEqual(['company_domain_skipped']);
    expect(notifuse.companies.map((company) => company.external_id).sort()).toEqual(['c1', 'c2']);
    expect(notifuse.companies.flatMap((company) => company.domains)).toEqual(['acme.com']);
  });

  it('keeps the name entered in Notifuse while Twenty has none', async () => {
    const notifuse = createFakeNotifuse();
    notifuse.addCompany({ name: 'Acme Corporation', domains: ['acme.com'] });
    for (let run = 0; run < 2; run += 1) {
      await syncCompanyRecords([twentyCompany('c1', '', 'acme.com')], notifuse.client);
      expect(notifuse.companies).toMatchObject([{ external_id: 'c1', name: 'Acme Corporation' }]);
    }
    await syncCompanyRecords([twentyCompany('c2', '', 'globex.com')], notifuse.client);
    expect(notifuse.companies[1]).toMatchObject({ external_id: 'c2', name: 'globex.com' });
  });

  it('lets one of two records with the same domain take over a company created by hand', async () => {
    const notifuse = createFakeNotifuse();
    const manual = notifuse.addCompany({ name: 'acme', domains: ['acme.com'] });
    const records = [
      twentyCompany('c1', 'Acme', 'acme.com'),
      twentyCompany('c2', 'Acme Labs', 'acme.com'),
    ];
    const res = await syncCompanyRecords(records, notifuse.client);
    expect(res.accepted).toEqual(new Set(['c1', 'c2']));
    expect(res.issues).toMatchObject([{ id: 'c2', code: 'company_domain_skipped' }]);
    expect(notifuse.companies).toMatchObject([
      { id: manual.id, external_id: 'c1', domains: ['acme.com'] },
      { external_id: 'c2', domains: [] },
    ]);
  });

  it('lets one record take over a company whose domains two records hold', async () => {
    const notifuse = createFakeNotifuse();
    const manual = notifuse.addCompany({ name: 'acme', domains: ['acme.com', 'acme.fr'] });
    const res = await syncCompanyRecords(
      [twentyCompany('c1', 'Acme', 'acme.com'), twentyCompany('c2', 'Acme France', 'acme.fr')],
      notifuse.client,
    );
    expect(res.accepted).toEqual(new Set(['c1', 'c2']));
    expect(notifuse.companies).toHaveLength(2);
    expect(notifuse.companies.map((company) => company.external_id).sort()).toEqual(['c1', 'c2']);
    expect(notifuse.companies[0]).toMatchObject({
      id: manual.id,
      domains: ['acme.com', 'acme.fr'],
    });
    expect(res.issues.map((issue) => issue.code)).toEqual(['company_domain_skipped']);
  });

  it('adds the free domains to a company that had none', async () => {
    const notifuse = createFakeNotifuse();
    notifuse.addCompany({ name: 'Other', external_id: 'erp-9', domains: ['taken.com'] });
    notifuse.addCompany({ name: 'Acme', external_id: 'c1' });
    const res = await syncCompanyRecords(
      [
        {
          id: 'c1',
          name: 'Acme',
          domainName: { primaryLinkUrl: 'taken.com', secondaryLinks: [{ url: 'acme.com' }] },
        },
      ],
      notifuse.client,
    );
    expect(notifuse.companies[1]!.domains).toEqual(['acme.com']);
    expect(res.issues).toMatchObject([{ detail: 'taken.com' }]);
  });

  it('does not take a server error for a refused domain', async () => {
    const notifuse = createFakeNotifuse();
    notifuse.hooks.before = async (route) => {
      if (route !== 'companies.upsert') return;
      notifuse.hooks.before = undefined;
      return { status: 500, body: { error: 'boom' } };
    };
    const record = twentyCompany('c1', 'Acme', 'acme.com');
    const res = await syncCompanyRecords([record], notifuse.client);
    expect(res.issues).toMatchObject([{ id: 'c1', code: 'rejected' }]);
    expect(notifuse.companies).toEqual([]);

    await syncCompanyRecords([record], notifuse.client);
    expect(notifuse.companies).toMatchObject([{ external_id: 'c1', domains: ['acme.com'] }]);
  });

  it('leaves out the refused domains only, and names them', async () => {
    const notifuse = createFakeNotifuse();
    notifuse.addCompany({ name: 'Other', external_id: 'erp-9', domains: ['taken.com'] });
    const links = (primary: string, ...others: string[]) => ({
      domainName: { primaryLinkUrl: primary, secondaryLinks: others.map((url) => ({ url })) },
    });
    const record = {
      id: 'c1',
      name: 'Acme',
      ...links('acme.com', 'gmail.com', 'taken.com', 'acme.fr'),
    };
    for (let run = 0; run < 2; run += 1) {
      const res = await syncCompanyRecords([record], notifuse.client);
      expect(notifuse.companies[1]!.domains).toEqual(['acme.com', 'acme.fr']);
      expect(res.issues).toMatchObject([{ detail: 'gmail.com, taken.com' }]);
    }

    // A company taken over receives the other domains at once.
    notifuse.addCompany({ name: 'globex', domains: ['globex.com'] });
    await syncCompanyRecords(
      [{ id: 'c2', name: 'Globex', ...links('globex.com', 'globex.fr') }],
      notifuse.client,
    );
    expect(notifuse.companies[2]).toMatchObject({
      external_id: 'c2',
      domains: ['globex.com', 'globex.fr'],
    });
  });

  it('keeps a company whose domain is a free email provider, at creation and at update', async () => {
    const notifuse = createFakeNotifuse();
    for (const name of ['Bakery', 'The Bakery']) {
      const res = await syncCompanyRecords(
        [twentyCompany('c1', name, 'gmail.com')],
        notifuse.client,
      );
      expect(res.accepted).toEqual(new Set(['c1']));
      expect(res.issues.map((issue) => issue.code)).toEqual(['company_domain_skipped']);
      expect(notifuse.companies).toMatchObject([{ external_id: 'c1', name, domains: [] }]);
    }
  });

  it.each(['acme.com', 'gmail.com'])('ends with one company when two events create it at the same time (%s)', async (domain) => {
    const notifuse = createFakeNotifuse();
    const record = twentyCompany('c1', 'Acme', domain);
    const [a, b] = await Promise.all([
      syncCompanyRecords([record], notifuse.client),
      syncCompanyRecords([record], notifuse.client),
    ]);
    expect([...a.issues, ...b.issues].filter((issue) => issue.code === 'rejected')).toEqual([]);
    expect([a.failed, b.failed]).toEqual([0, 0]);
    expect(notifuse.companies).toHaveLength(1);
    // Both reads came before the first write: one of the two creations was refused.
    const creations = notifuse.calls.filter((call) => call.body.create_only === true);
    expect(creations.length).toBeGreaterThan(1);
  });

  it('reports a refused company and goes on with the others', async () => {
    const notifuse = createFakeNotifuse();
    const create = notifuse.client.createCompany.bind(notifuse.client);
    vi.spyOn(notifuse.client, 'createCompany').mockImplementation(async (company) => {
      if (company.external_id === 'bad') {
        throw new NotifuseApiError({ message: 'invalid country', status: 400, endpoint: '' });
      }
      return create(company);
    });
    const res = await syncCompanyRecords(
      [twentyCompany('bad', 'Bad', 'bad.com'), twentyCompany('c1', 'Acme')],
      notifuse.client,
    );
    expect(res.failed).toBe(1);
    expect(res.accepted).toEqual(new Set(['c1']));
    expect(res.issues).toEqual([
      { kind: 'company', id: 'bad', label: 'Bad', code: 'rejected', detail: 'invalid country' },
    ]);
  });

  it('stops on an error that is not about the company', async () => {
    const notifuse = createFakeNotifuse();
    vi.spyOn(notifuse.client, 'createCompany').mockRejectedValue(
      new NotifuseApiError({ message: 'down', status: 503, endpoint: '' }),
    );
    await expect(
      syncCompanyRecords([twentyCompany('c1', 'Acme')], notifuse.client),
    ).rejects.toMatchObject({ status: 503 });
  });
});

describe('checkCompanySupport', () => {
  it('recognizes a Notifuse without companies and a key without access', async () => {
    const codeFor = async (companies: 'ok' | 'missing' | 'forbidden') => {
      const res = await checkCompanySupport(createFakeNotifuse({ companies }).client);
      return [res.supported, res.issues[0]?.code];
    };
    expect(await codeFor('ok')).toEqual([true, undefined]);
    expect(await codeFor('missing')).toEqual([false, 'companies_unsupported']);
    expect(await codeFor('forbidden')).toEqual([false, 'companies_forbidden']);
  });
});
