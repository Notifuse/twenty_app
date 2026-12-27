import { RetryableLogicFunctionError } from 'twenty-sdk/logic-function';
import { describe, expect, it, vi } from 'vitest';

import {
  handleCompanyCreatedEvents,
  handleCompanyUpdatedEvents,
  handleNightlyIncrementalCron,
  handlePeopleUpsertEvents,
  handleSyncPageWorker,
  type GenericRecordEventItem,
  type SyncPagePayload,
  type SyncRuntimeDeps,
} from 'src/sync/handlers';
import { handleListMemberAddedEvents } from 'src/sync/list-sync-handlers';
import { createFakeNotifuse } from 'src/sync/__tests__/fake-notifuse';
import { DEFAULT_FIELD_MAPPING } from 'src/sync/mapping-schema';
import { readSyncIssues } from 'src/sync/sync-issues';
import { readSyncStatus, startSyncRun, type KvStoreLike } from 'src/sync/sync-lock';
import { type TwentySyncReader } from 'src/sync/twenty-reader';

type TwentyRecord = Record<string, unknown> & { id: string };

const person = (id: string, email: string, companyId: string | null, jobTitle = ''): TwentyRecord => ({
  id,
  name: { firstName: id, lastName: '' },
  emails: { primaryEmail: email },
  companyId,
  jobTitle,
});
const company = (id: string, name: string): TwentyRecord => ({ id, name });

const setup = (
  opts: {
    companies?: 'ok' | 'missing' | 'forbidden';
    env?: Record<string, string>;
    pageSize?: number;
  } = {},
) => {
  const twenty = { people: [] as TwentyRecord[], companies: [] as TwentyRecord[] };
  const notifuse = createFakeNotifuse({ companies: opts.companies });
  const store = new Map<string, unknown>();
  const kv: KvStoreLike = {
    get: async <T,>(k: string) => (store.has(k) ? (store.get(k) as T) : null),
    set: async <T,>(k: string, v: T) => void store.set(k, v),
    delete: async (k: string) => store.delete(k),
  };
  const pageOf = (records: TwentyRecord[], cursor?: string | null) => {
    const size = opts.pageSize ?? 200;
    const from = Number(cursor ?? 0);
    const hasNextPage = from + size < records.length;
    return {
      records: records.slice(from, from + size),
      hasNextPage,
      endCursor: hasNextPage ? String(from + size) : null,
    };
  };
  const emptyPage = { records: [], endCursor: null, hasNextPage: false };
  const reader: TwentySyncReader = {
    fetchPeopleByIds: async (ids) => twenty.people.filter((p) => ids.includes(p.id)),
    fetchPeoplePage: async (_config, page) => pageOf(twenty.people, page?.cursor),
    fetchPeopleByCompanyIds: async () => emptyPage,
    fetchCompaniesByIds: async (ids) =>
      new Map(twenty.companies.filter((c) => ids.includes(c.id)).map((c) => [c.id, c])),
    fetchCompaniesPage: async (page) => pageOf(twenty.companies, page?.cursor),
    fetchOpportunitiesForPeople: async () => [],
    fetchUpdatedCompanyIds: async () => emptyPage,
    fetchUpdatedOpportunityRefs: async () => emptyPage,
    hasOtherActivePersonWithEmail: async () => false,
  };
  const queue: SyncPagePayload[] = [];
  const jobIds: string[] = [];
  const deps: SyncRuntimeDeps = {
    env: {
      NOTIFUSE_API_URL: 'https://acme.notifuse.cloud',
      NOTIFUSE_WORKSPACE_ID: 'acme',
      NOTIFUSE_API_KEY: 'secret',
      CONTACT_SYNC_ENABLED: 'true',
      COMPANY_SYNC_ENABLED: 'true',
      FIELD_MAPPING_JSON: JSON.stringify(DEFAULT_FIELD_MAPPING),
      ...opts.env,
    },
    reader,
    kv,
    enqueueJobs: async ({ jobs }) => {
      for (const job of jobs) {
        jobIds.push(job.jobId ?? '');
        queue.push(job.payload as unknown as SyncPagePayload);
      }
    },
    createNotifuseClient: () => notifuse.client,
    now: () => 1_700_000_000_000,
  };
  const drain = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      await handleSyncPageWorker(job, deps);
    }
  };
  return { twenty, notifuse, deps, kv, reader, queue, jobIds, drain };
};

const personUpdated = (
  id: string,
  before: string | null,
  after: string | null,
): GenericRecordEventItem => ({
  recordId: id,
  properties: {
    before: { id, companyId: before },
    after: { id, companyId: after },
    updatedFields: ['company', 'companyId'],
  },
});

describe('contacts and their companies', () => {
  it('creates the missing company and links the contact with its role', async () => {
    const { twenty, notifuse, deps } = setup();
    twenty.companies = [company('c1', 'Acme')];
    twenty.people = [person('p1', 'a@acme.com', 'c1', 'CTO'), person('p2', 'b@solo.com', null)];

    const res = await handlePeopleUpsertEvents([{ recordId: 'p1' }, { recordId: 'p2' }], deps);

    expect(res).toEqual({ synced: 2, failed: 0, skipped: 0 });
    expect(notifuse.contacts.find((c) => c.email === 'a@acme.com')?.companies).toEqual([
      { company_id: notifuse.companies[0]!.id, primary: true, role: 'CTO' },
    ]);
    expect(notifuse.companiesOf('b@solo.com')).toEqual([]);
  });

  it('sends the contact without a link when its company cannot be stored', async () => {
    const { twenty, notifuse, deps, kv } = setup();
    twenty.companies = [{ id: 'c1', name: '' }];
    twenty.people = [person('p1', 'a@acme.com', 'c1'), person('p2', 'b@acme.com', 'trashed')];

    const res = await handlePeopleUpsertEvents([{ recordId: 'p1' }, { recordId: 'p2' }], deps);

    expect(res).toEqual({ synced: 2, failed: 0, skipped: 0 });
    expect(notifuse.contacts.map((c) => c.email).sort()).toEqual(['a@acme.com', 'b@acme.com']);
    expect(await readSyncIssues(kv)).toEqual([]);
  });

  it('moves the contact when the Person changes company, and keeps links made in Notifuse', async () => {
    const { twenty, notifuse, deps, drain } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);
    const manual = notifuse.addCompany({ name: 'Side project' });
    notifuse.contacts[0]!.companies.push({ company_id: manual.id, primary: false });

    twenty.people[0]!.companyId = 'c2';
    await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps, {
      filterByUpdatedFields: true,
    });
    await drain();
    expect(notifuse.companiesOf('a@acme.com').sort()).toEqual(['Globex', 'Side project']);

    twenty.people[0]!.companyId = null;
    await handlePeopleUpsertEvents([personUpdated('p1', 'c2', null)], deps, {
      filterByUpdatedFields: true,
    });
    await drain();
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Side project']);
  });

  it('keeps the current company when a late event says the Person left it', async () => {
    const { twenty, notifuse, deps, drain } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);

    // The Person went to c2 and came back to c1 before the first event was handled.
    await handlePeopleUpsertEvents(
      [personUpdated('p1', 'c1', 'c2'), personUpdated('p1', 'c2', 'c1')],
      deps,
      { filterByUpdatedFields: true },
    );
    await drain();
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Acme']);
  });

  it('ends in the current company when the events of two quick moves cross', async () => {
    const { twenty, notifuse, deps, drain } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);

    // The first event reads "c2", then its import waits while the Person goes back to c1.
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    let reached = () => {};
    const waiting = new Promise<void>((resolve) => (reached = resolve));
    notifuse.hooks.before = async (route) => {
      if (route !== 'contacts.import') return;
      notifuse.hooks.before = undefined;
      reached();
      await released;
    };
    twenty.people = [person('p1', 'a@acme.com', 'c2')];
    const late = handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps);
    await waiting;

    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([personUpdated('p1', 'c2', 'c1')], deps);
    await drain();
    release();
    await late;
    expect(notifuse.companiesOf('a@acme.com').sort()).toEqual(['Acme', 'Globex']);

    await drain();
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Acme']);
  });

  it('follows a Person who moves again while the link is being removed', async () => {
    const { twenty, notifuse, deps, drain } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex'), company('c3', 'Initech')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);
    twenty.people = [person('p1', 'a@acme.com', 'c2')];
    await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps);

    notifuse.hooks.before = async (route) => {
      if (route !== 'contacts.import') return;
      notifuse.hooks.before = undefined;
      twenty.people = [person('p1', 'a@acme.com', 'c3')];
    };
    await drain();
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Initech']);
  });

  it('fails the job when a link could not be removed, so that it runs again', async () => {
    const { twenty, notifuse, deps, queue } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);
    twenty.people = [person('p1', 'a@acme.com', 'c2')];
    await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps);

    const job = queue[0]!;
    notifuse.hooks.before = async (route) =>
      route === 'companies.unlink'
        ? { status: 200, body: { results: [{ email: 'a@acme.com', status: 'error', error: 'x' }] } }
        : undefined;
    await expect(handleSyncPageWorker(job, deps)).rejects.toThrow();

    notifuse.hooks.before = undefined;
    await handleSyncPageWorker(job, deps);
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Globex']);
  });

  it('restores the link when the Person comes back while it is being removed', async () => {
    const { twenty, notifuse, deps, queue, drain } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);
    twenty.people = [person('p1', 'a@acme.com', 'c2')];
    await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps);

    let reached = false;
    notifuse.hooks.before = async (route) => {
      if (route !== 'companies.unlink') return;
      notifuse.hooks.before = undefined;
      reached = true;
      // The way back is handled in full before this removal goes through.
      twenty.people = [person('p1', 'a@acme.com', 'c1')];
      await handlePeopleUpsertEvents([personUpdated('p1', 'c2', 'c1')], deps);
      await drain();
    };
    await handleSyncPageWorker(queue.shift()!, deps);
    expect(reached).toBe(true);
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Acme']);
  });

  it('removes a first company that a late import linked again', async () => {
    const { twenty, notifuse, deps, drain } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    let reached = false;
    notifuse.hooks.before = async (route) => {
      if (route !== 'contacts.import') return;
      notifuse.hooks.before = undefined;
      reached = true;
      twenty.people = [person('p1', 'a@acme.com', 'c2')];
      await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps);
      await drain();
    };
    await handlePeopleUpsertEvents([personUpdated('p1', null, 'c1')], deps);
    expect(reached).toBe(true);
    await drain();
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Globex']);
  });

  it('leaves the links of the contact that already has the new email', async () => {
    const { twenty, notifuse, deps, drain } = setup();
    const acme = notifuse.addCompany({ name: 'Acme', external_id: 'c1' });
    const link = { company_id: acme.id, primary: true };
    notifuse.contacts.push(
      { email: 'old@acme.com', external_id: 'p1', companies: [{ ...link }] },
      { email: 'new@acme.com', companies: [{ ...link }] },
    );
    twenty.companies = [company('c2', 'Globex')];
    twenty.people = [person('p1', 'new@acme.com', 'c2')];
    await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps);
    await drain();
    expect(notifuse.companiesOf('new@acme.com')).toEqual(['Acme']);
  });

  it('keeps a company when two People who share an email swap theirs', async () => {
    const { twenty, notifuse, deps, drain } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'info@acme.com', 'c2'), person('p2', 'info@acme.com', 'c1')];
    await handlePeopleUpsertEvents(
      [personUpdated('p1', 'c1', 'c2'), personUpdated('p2', 'c2', 'c1')],
      deps,
    );
    await drain();
    expect(notifuse.companiesOf('info@acme.com')).toEqual(['Acme']);
  });

  it('keeps the Person imported last when only the other one moved', async () => {
    const { twenty, notifuse, deps, drain } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [
      person('p1', 'info@acme.com', 'c2'),
      person('p2', 'info@acme.com', 'c1', 'CFO'),
    ];
    await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2'), { recordId: 'p2' }], deps);
    await drain();
    expect(notifuse.contacts).toMatchObject([
      { external_id: 'p2', companies: [{ role: 'CFO', primary: true }] },
    ]);
    expect(notifuse.companiesOf('info@acme.com')).toEqual(['Acme']);
  });

  it('retries the removal when Twenty cannot be read', async () => {
    const { twenty, notifuse, deps, reader, queue } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);
    twenty.people = [person('p1', 'a@acme.com', 'c2')];
    await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps);
    vi.spyOn(reader, 'fetchPeopleByIds').mockRejectedValueOnce(new Error('fetch failed'));
    await expect(handleSyncPageWorker(queue[0]!, deps)).rejects.toBeInstanceOf(
      RetryableLogicFunctionError,
    );
    await handleSyncPageWorker(queue[0]!, deps);
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Globex']);
  });

  it('removes no link with a key that cannot read companies', async () => {
    const { twenty, notifuse, deps, drain } = setup();
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);
    notifuse.hooks.before = async (route) =>
      route === 'companies.list' ? { status: 403, body: { error: 'forbidden' } } : undefined;
    twenty.people = [person('p1', 'a@acme.com', 'c2')];
    await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps);
    await drain();
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Acme']);
  });

  it('removes the old link after an import or a removal that failed', async () => {
    for (const failing of ['contacts.import', 'companies.unlink']) {
      const { twenty, notifuse, deps, queue } = setup();
      twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
      twenty.people = [person('p1', 'a@acme.com', 'c1')];
      await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);

      notifuse.hooks.before = async (route) =>
        route === failing ? { status: 500, body: { error: 'boom' } } : undefined;
      twenty.people = [person('p1', 'a@acme.com', 'c2')];
      await handlePeopleUpsertEvents([personUpdated('p1', 'c1', 'c2')], deps).catch(() => null);
      expect(queue).toHaveLength(1);
      await expect(handleSyncPageWorker(queue[0]!, deps)).rejects.toBeInstanceOf(
        RetryableLogicFunctionError,
      );

      notifuse.hooks.before = undefined;
      await handleSyncPageWorker(queue[0]!, deps);
      expect(notifuse.companiesOf('a@acme.com'), failing).toEqual(['Globex']);
    }
  });

  it('sends the contact without its link when Notifuse refuses the link', async () => {
    const { twenty, notifuse, deps, kv } = setup();
    const links = Array.from({ length: 50 }, (_, i) => ({
      company_id: notifuse.addCompany({ name: `Company ${i}` }).id,
      primary: false,
    }));
    notifuse.contacts.push({ email: 'old@acme.com', external_id: 'p1', companies: links });
    twenty.companies = [company('c1', 'Acme')];
    twenty.people = [person('p1', 'new@acme.com', 'c1')];

    const res = await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);

    expect(res).toMatchObject({ synced: 1, failed: 0 });
    expect(notifuse.contacts[0]).toMatchObject({ email: 'new@acme.com' });
    expect(notifuse.contacts[0]!.companies).toHaveLength(50);
    expect(await readSyncIssues(kv)).toMatchObject([
      { kind: 'contact', id: 'p1', code: 'contact_link_skipped' },
    ]);
  });

  it('sends the contacts when the company routes fail', async () => {
    for (const failing of ['companies.list', 'companies.get']) {
      const { twenty, notifuse, deps } = setup();
      twenty.companies = [company('c1', 'Acme')];
      twenty.people = [person('p1', 'a@acme.com', 'c1')];
      notifuse.hooks.before = async (route) =>
        route === failing ? { status: 500, body: { error: 'boom' } } : undefined;
      expect(await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps)).toMatchObject({
        synced: 1,
        failed: 0,
      });
      expect(notifuse.companiesOf('a@acme.com')).toEqual([]);
    }
  });

  it('sends one contact for two People who share an email', async () => {
    const { twenty, notifuse, deps } = setup();
    notifuse.addCompany({ name: 'Acme', external_id: 'c1' });
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'info@acme.com', 'c1'), person('p2', 'info@acme.com', 'c2')];

    await handlePeopleUpsertEvents([{ recordId: 'p1' }, { recordId: 'p2' }], deps);

    expect(notifuse.contacts).toMatchObject([{ email: 'info@acme.com', external_id: 'p2' }]);
    expect(notifuse.companiesOf('info@acme.com')).toEqual(['Globex']);
  });

  it('follows the job title only when companies are synced', async () => {
    const jobTitleChanged = {
      recordId: 'p1',
      properties: { updatedFields: ['jobTitle'] },
    };
    const mapping = JSON.stringify({
      ...DEFAULT_FIELD_MAPPING,
      native: Object.fromEntries(
        Object.entries(DEFAULT_FIELD_MAPPING.native).filter(
          ([, ref]) => (ref as { path?: string } | undefined)?.path !== 'jobTitle',
        ),
      ),
    });
    const synced = async (enabled: string) => {
      const { twenty, notifuse, deps } = setup({
        env: { COMPANY_SYNC_ENABLED: enabled, FIELD_MAPPING_JSON: mapping },
      });
      twenty.people = [person('p1', 'a@acme.com', null)];
      await handlePeopleUpsertEvents([jobTitleChanged], deps, { filterByUpdatedFields: true });
      return notifuse.contacts.length;
    };
    expect(await synced('true')).toBe(1);
    expect(await synced('false')).toBe(0);
  });

  it('sends the contacts alone to a Notifuse without companies, and says so', async () => {
    for (const [companies, code] of [
      ['missing', 'companies_unsupported'],
      ['forbidden', 'companies_forbidden'],
    ] as const) {
      const { twenty, notifuse, deps, kv } = setup({ companies });
      twenty.companies = [company('c1', 'Acme')];
      twenty.people = [person('p1', 'a@acme.com', 'c1')];
      expect(await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps)).toMatchObject({
        synced: 1,
        failed: 0,
      });
      const sent = notifuse.calls.find((call) => call.route === 'contacts.import')!;
      expect((sent.body.contacts as object[])[0]).not.toHaveProperty('companies');
      expect((await readSyncIssues(kv)).map((issue) => issue.code)).toEqual([code]);
    }
  });

  it('calls no company route and sends no link while the option is off', async () => {
    const { twenty, notifuse, deps } = setup({ env: { COMPANY_SYNC_ENABLED: 'false' } });
    twenty.companies = [company('c1', 'Acme')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handlePeopleUpsertEvents([personUpdated('p1', 'c0', 'c1')], deps);
    expect(await handleCompanyCreatedEvents([{ recordId: 'c1' }], deps)).toEqual({
      skipped: 'company_sync_disabled',
    });
    expect(notifuse.calls.map((call) => call.route)).toEqual(['contacts.import']);
    expect((notifuse.calls[0]!.body.contacts as object[])[0]).not.toHaveProperty('companies');
  });

  it('keeps the reason of a refused contact until it goes through', async () => {
    const { twenty, notifuse, deps, kv } = setup();
    notifuse.contacts.push(
      { email: 'new@acme.com', companies: [] },
      { email: 'old@acme.com', external_id: 'p1', companies: [] },
    );
    twenty.people = [person('p1', 'new@acme.com', null)];

    expect(await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps)).toMatchObject({ failed: 1 });
    expect(await readSyncIssues(kv)).toMatchObject([
      { kind: 'contact', id: 'p1', label: 'new@acme.com', code: 'contact_identity_conflict' },
    ]);

    notifuse.contacts.pop();
    await handlePeopleUpsertEvents([{ recordId: 'p1' }], deps);
    expect(await readSyncIssues(kv)).toEqual([]);
  });

  it('links the contacts of a mapped list too', async () => {
    const { twenty, notifuse, deps } = setup({
      env: {
        LIST_MAPPING_JSON: JSON.stringify({
          version: 1,
          revision: 1,
          workspaceId: 'acme',
          mappings: [
            {
              twentyListId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              notifuseListId: 'news',
              enabled: true,
              syncMode: 'add_only',
              skipDoubleOptIn: false,
            },
          ],
        }),
      },
    });
    vi.spyOn(notifuse.client, 'getList').mockResolvedValue({ id: 'news', name: 'News', is_double_optin: false, is_public: false });
    vi.spyOn(notifuse.client, 'getContactListByIds').mockResolvedValue(null);
    twenty.companies = [company('c1', 'Acme')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];

    const res = await handleListMemberAddedEvents(
      [{ properties: { after: { personId: 'p1', listId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } } }],
      deps,
    );
    expect(res).toMatchObject({ synced: 1, failed: 0 });
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Acme']);
    const imports = notifuse.calls.filter((call) => call.route === 'contacts.import');
    expect(imports.map((call) => call.body.subscribe_to_lists)).toEqual([['news'], ['news']]);
  });
});

describe('company events', () => {
  it('syncs created companies, and updated ones when a synced field changes', async () => {
    const { twenty, notifuse, deps } = setup();
    twenty.companies = [company('c1', 'Acme')];
    expect(await handleCompanyCreatedEvents([{ recordId: 'c1' }], deps)).toEqual({
      synced: 1,
      failed: 0,
    });

    twenty.companies[0]!.name = 'Acme Inc';
    const updated = (field: string) =>
      handleCompanyUpdatedEvents(
        [{ recordId: 'c1', properties: { updatedFields: [field] } }],
        deps,
      );
    await updated('position');
    expect(notifuse.companies[0]!.name).toBe('Acme');
    await updated('name');
    expect(notifuse.companies[0]!.name).toBe('Acme Inc');
  });
});

describe('runs over every record', () => {
  it('syncs all pages of companies, then all pages of people', async () => {
    const { twenty, notifuse, deps, kv, queue, jobIds, drain } = setup({ pageSize: 2 });
    twenty.companies = ['c1', 'c2', 'c3'].map((id) => company(id, `Company ${id}`));
    twenty.people = ['p1', 'p2', 'p3'].map((id, i) => person(id, `${id}@acme.com`, `c${i + 1}`));

    await handleNightlyIncrementalCron(deps);
    expect(queue).toHaveLength(1);
    await drain();

    expect(jobIds.map((id) => id.split('-').pop())).toEqual(['c0', 'c1', 'p0', 'p1']);
    expect(notifuse.companies).toHaveLength(3);
    expect(notifuse.companiesOf('p3@acme.com')).toEqual(['Company c3']);
    // The companies were there first: no contact had to be sent twice.
    expect(notifuse.calls.filter((call) => call.route === 'contacts.import')).toHaveLength(2);
    expect(await readSyncStatus(kv)).toMatchObject({
      inProgress: false,
      syncedCount: 3,
      companySyncedCount: 3,
      companyErrorCount: 0,
      lastError: null,
    });
  });

  it('goes straight to the people when Notifuse has no companies', async () => {
    const { twenty, notifuse, deps, jobIds, drain } = setup({ companies: 'missing', pageSize: 1 });
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await handleNightlyIncrementalCron(deps);
    await drain();
    expect(jobIds.map((id) => id.split('-').pop())).toEqual(['c0', 'p0']);
    expect(notifuse.contacts).toHaveLength(1);
  });

  it('treats a page queued before the update as a page of people', async () => {
    const { twenty, notifuse, deps, kv } = setup();
    twenty.companies = [company('c1', 'Acme')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    await startSyncRun(kv, { runId: 'full_1', mode: 'full', mappingRevision: DEFAULT_FIELD_MAPPING.revision });
    await handleSyncPageWorker(
      { mode: 'full', runId: 'full_1', mappingRevision: DEFAULT_FIELD_MAPPING.revision, pageIndex: 3 },
      deps,
    );
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Acme']);
    expect((await readSyncStatus(kv)).inProgress).toBe(false);
  });

  it('gives the same result when a page runs twice', async () => {
    const { twenty, notifuse, deps, kv } = setup();
    twenty.companies = [company('c1', 'Acme')];
    twenty.people = [person('p1', 'a@acme.com', 'c1')];
    const page: SyncPagePayload = {
      mode: 'full',
      phase: 'companies',
      runId: 'full_1',
      mappingRevision: DEFAULT_FIELD_MAPPING.revision,
      pageIndex: 0,
    };
    await startSyncRun(kv, { runId: 'full_1', mode: 'full', mappingRevision: page.mappingRevision });
    for (const phase of ['companies', 'companies', 'people', 'people'] as const) {
      await handleSyncPageWorker({ ...page, phase }, deps);
    }
    expect(notifuse.companies).toHaveLength(1);
    expect(notifuse.contacts).toHaveLength(1);
    expect(notifuse.companiesOf('a@acme.com')).toEqual(['Acme']);
  });

  it('stops when the settings point at another workspace', async () => {
    const { twenty, notifuse, deps, kv, queue } = setup({ pageSize: 1 });
    twenty.companies = [company('c1', 'Acme'), company('c2', 'Globex')];
    await handleNightlyIncrementalCron(deps);
    await handleSyncPageWorker(queue.shift()!, deps);
    expect(notifuse.companies).toHaveLength(1);

    deps.env.NOTIFUSE_WORKSPACE_ID = 'other';
    const calls = notifuse.calls.length;
    expect(await handleSyncPageWorker(queue.shift()!, deps)).toEqual({ skipped: 'target_changed' });
    expect(notifuse.calls).toHaveLength(calls);
    expect(queue).toEqual([]);
    expect((await readSyncStatus(kv)).inProgress).toBe(false);
  });

  it('covers the first night again when it was cut short', async () => {
    const { twenty, notifuse, deps, queue, drain } = setup();
    let now = 1_700_000_000_000;
    deps.now = () => now;
    twenty.people = [person('p1', 'a@acme.com', null)];
    notifuse.hooks.before = async (route) =>
      route === 'contacts.import' ? { status: 500, body: { error: 'boom' } } : undefined;
    await handleNightlyIncrementalCron(deps);
    const start = queue[0]!.updatedAfter;
    await expect(drain()).rejects.toThrow();
    queue.length = 0;

    now += 24 * 60 * 60 * 1000;
    await handleNightlyIncrementalCron(deps);
    expect(queue[0]!.updatedAfter).toBe(start);
  });

  it('syncs the people when the companies fail, and covers the period again', async () => {
    const day = 24 * 60 * 60 * 1000;
    // Notifuse stops answering on companies from the start, or once their pages are done.
    for (const failFrom of ['companies', 'people'] as const) {
      const { twenty, notifuse, deps, kv, queue, drain } = setup();
      let now = 1_700_000_000_000;
      deps.now = () => now;
      const failCompanies = () => {
        notifuse.hooks.before = async (route) =>
          route.startsWith('companies.') ? { status: 500, body: { error: 'boom' } } : undefined;
      };
      twenty.companies = [company('c1', 'Acme')];
      twenty.people = [person('p1', 'a@acme.com', 'c1')];

      if (failFrom === 'companies') failCompanies();
      await handleNightlyIncrementalCron(deps);
      const start = queue[0]!.updatedAfter;
      if (failFrom === 'people') {
        await handleSyncPageWorker(queue.shift()!, deps);
        failCompanies();
      }
      await drain();
      expect(notifuse.contacts).toHaveLength(1);
      expect(notifuse.companiesOf('a@acme.com')).toEqual([]);
      expect((await readSyncIssues(kv)).map((issue) => issue.code)).toContain('companies_failed');

      notifuse.hooks.before = undefined;
      now += day;
      await handleNightlyIncrementalCron(deps);
      expect(queue[0]!.updatedAfter, failFrom).toBe(start);
      await drain();
      expect(notifuse.companiesOf('a@acme.com')).toEqual(['Acme']);
      expect(await readSyncIssues(kv)).toEqual([]);

      now += day;
      await handleNightlyIncrementalCron(deps);
      expect(Date.parse(queue[0]!.updatedAfter!)).toBeGreaterThan(Date.parse(start!) + day);
    }
  });
});
