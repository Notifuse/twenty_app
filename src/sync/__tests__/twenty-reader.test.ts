import type { CoreApiClient } from 'twenty-client-sdk/core';
import type { MetadataApiClient } from 'twenty-client-sdk/metadata';
import type { RestApiClient } from 'twenty-client-sdk/rest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EMAIL_PREVIEW_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { DEFAULT_FIELD_MAPPING, type FieldMappingConfig } from 'src/sync/mapping-schema';
import {
  clearPreviewFrontComponentIdCache,
  DefaultTwentySyncReader,
  resolvePreviewFrontComponentId,
} from 'src/sync/twenty-reader';

const makeDeps = () => {
  const rest = {
    get: vi.fn(),
    post: vi.fn(),
  };
  const core = {
    query: vi.fn(),
  };
  const metadata = {
    query: vi.fn(),
  };
  const reader = new DefaultTwentySyncReader(
    rest as unknown as RestApiClient,
    core as unknown as CoreApiClient,
    metadata as unknown as MetadataApiClient,
  );
  return { rest, core, metadata, reader };
};

const NO_COMPANY_MAPPING: FieldMappingConfig = {
  ...DEFAULT_FIELD_MAPPING,
  native: { first_name: { object: 'person', path: 'name.firstName' } },
  scalarCustom: {},
  jsonSlot: null,
  jsonAttributes: [],
};

describe('DefaultTwentySyncReader', () => {
  afterEach(() => {
    clearPreviewFrontComponentIdCache();
  });

  it('fetches people by ids, pages, and company ids', async () => {
    const { rest, reader } = makeDeps();
    rest.get
      .mockResolvedValueOnce({
        data: { people: [{ id: 'p-1' }, { id: 'p-2' }] },
      })
      .mockResolvedValueOnce({
        data: { people: [{ id: 'p-3' }] },
        pageInfo: { hasNextPage: true, endCursor: 'cur-1' },
        totalCount: 5,
      })
      .mockResolvedValueOnce({
        data: { people: [{ id: 'p-4' }] },
        pageInfo: { hasNextPage: false, endCursor: null },
      });

    const byIds = await reader.fetchPeopleByIds(
      ['p-1', 'p-2', 'p-1', ''],
      DEFAULT_FIELD_MAPPING,
    );
    expect(byIds).toEqual([{ id: 'p-1' }, { id: 'p-2' }]);
    expect(rest.get).toHaveBeenNthCalledWith(1, '/rest/people', {
      query: { depth: 0, limit: 2, filter: 'id[in]:[p-1,p-2]' },
    });

    const page = await reader.fetchPeoplePage(DEFAULT_FIELD_MAPPING, {
      cursor: 'c0',
      updatedAfter: '2026-12-01T00:00:00Z',
      limit: 50,
    });
    expect(page).toEqual({
      records: [{ id: 'p-3' }],
      hasNextPage: true,
      endCursor: 'cur-1',
      totalCount: 5,
    });

    expect(
      await reader.fetchPeopleByCompanyIds([], DEFAULT_FIELD_MAPPING),
    ).toEqual({ records: [], endCursor: null, hasNextPage: false });

    const byCompany = await reader.fetchPeopleByCompanyIds(
      ['co-1', 'co-1'],
      DEFAULT_FIELD_MAPPING,
      { cursor: 'c1', limit: 20 },
    );
    expect(byCompany.records).toEqual([{ id: 'p-4' }]);
    expect(rest.get).toHaveBeenNthCalledWith(3, '/rest/people', {
      query: {
        depth: 0,
        limit: 20,
        filter: 'companyId[in]:[co-1]',
        starting_after: 'c1',
      },
    });
  });

  it('fetches companies only when mapped and deduplicates paginated opportunities', async () => {
    const { rest, reader } = makeDeps();

    const skipped = await reader.fetchCompaniesByIds(['co-1'], NO_COMPANY_MAPPING);
    expect(skipped.size).toBe(0);
    expect(rest.get).not.toHaveBeenCalled();

    rest.get
      .mockResolvedValueOnce({
        data: { companies: [{ id: 'co-1', name: 'Acme' }, { name: 'NoId' }] },
      })
      .mockResolvedValueOnce({
        data: { opportunities: [{ id: 'op-1', pointOfContactId: 'p-1' }] },
        pageInfo: { hasNextPage: true, endCursor: 'op-cur-1' },
      })
      .mockResolvedValueOnce({
        data: { opportunities: [{ id: 'op-2', pointOfContactId: 'p-1' }] },
        pageInfo: { hasNextPage: false, endCursor: null },
      })
      .mockResolvedValueOnce({
        data: {
          opportunities: [
            { id: 'op-2', companyId: 'co-1' },
            { id: 'op-3', companyId: 'co-1' },
          ],
        },
        pageInfo: { hasNextPage: false, endCursor: null },
      });

    const companies = await reader.fetchCompaniesByIds(['co-1'], DEFAULT_FIELD_MAPPING);
    expect(companies.get('co-1')).toEqual({ id: 'co-1', name: 'Acme' });

    const opps = await reader.fetchOpportunitiesForPeople(['p-1'], ['co-1']);
    expect(opps.map((o) => o.id).sort()).toEqual(['op-1', 'op-2', 'op-3']);
  });

  it('fetches updated company ids, opportunity refs, and checks duplicate emails via GraphQL', async () => {
    const { rest, core, reader } = makeDeps();
    rest.get
      .mockResolvedValueOnce({
        data: { companies: [{ id: 'co-1' }, {}, { id: 'co-2' }] },
        pageInfo: { hasNextPage: true, endCursor: 'cur-co' },
      })
      .mockResolvedValueOnce({
        data: { opportunities: [{ pointOfContactId: 'p-1', companyId: 'co-1' }] },
        pageInfo: { hasNextPage: false, endCursor: null },
      });

    core.query
      .mockResolvedValueOnce({
        people: {
          edges: [
            { node: { id: 'p-1', emails: { primaryEmail: 'a_b%1@example.com' } } },
            { node: { id: 'p-2', emails: { primaryEmail: 'A_B%1@example.com' } } },
          ],
        },
      })
      .mockResolvedValueOnce({
        people: {
          edges: [
            { node: { id: 'p-1', emails: { primaryEmail: 'a_b%1@example.com' } } },
          ],
        },
      });

    const companyIds = await reader.fetchUpdatedCompanyIds('2026-12-01T00:00:00Z', 'c0');
    expect(companyIds).toEqual({
      records: ['co-1', 'co-2'],
      endCursor: 'cur-co',
      hasNextPage: true,
    });

    const oppRefs = await reader.fetchUpdatedOpportunityRefs('2026-12-01T00:00:00Z');
    expect(oppRefs.records).toEqual([{ pointOfContactId: 'p-1', companyId: 'co-1' }]);

    expect(await reader.hasOtherActivePersonWithEmail(' A_B%1@example.com ', 'p-1')).toBe(
      true,
    );
    expect(await reader.hasOtherActivePersonWithEmail('a_b%1@example.com', 'p-1')).toBe(
      false,
    );
    expect(core.query).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        people: expect.objectContaining({
          __args: expect.objectContaining({
            filter: { emails: { primaryEmail: { ilike: 'a\\_b\\%1@example.com' } } },
          }),
        }),
      }),
    );
  });

  it('lists message lists, members pages, and mapped list ids per person', async () => {
    const { rest, reader } = makeDeps();
    rest.get
      .mockResolvedValueOnce({
        data: {
          messageLists: [
            { id: 'ml-1', name: '  VIP Clients  ', description: 'Top accounts' },
            { id: 'ml-2', name: '   ', description: null },
          ],
        },
        pageInfo: { hasNextPage: true, endCursor: 'ml-cur-1' },
      })
      .mockResolvedValueOnce({
        data: { messageLists: [{ id: 'ml-3', name: 'Leads', description: '' }] },
        pageInfo: { hasNextPage: false, endCursor: null },
      })
      .mockResolvedValueOnce({
        data: {
          messageListMembers: [
            { id: 'm-1', listId: 'ml-1', personId: 'p-1', updatedAt: '2026-12-01T00:00:00Z' },
            { id: 'm-bad', listId: 'ml-1' },
          ],
        },
        pageInfo: { hasNextPage: false, endCursor: null },
      })
      .mockResolvedValueOnce({
        data: {
          messageListMembers: [
            { personId: 'p-1', listId: 'ml-1' },
            { personId: 'p-1', listId: 'ml-2' },
          ],
        },
        pageInfo: { hasNextPage: true, endCursor: 'mem-cur' },
      })
      .mockResolvedValueOnce({
        data: {
          messageListMembers: [{ personId: 'p-2', listId: 'ml-1' }],
        },
        pageInfo: { hasNextPage: false, endCursor: null },
      });

    const lists = await reader.listMessageLists();
    expect(lists).toEqual([
      { id: 'ml-1', name: 'VIP Clients', description: 'Top accounts' },
      { id: 'ml-2', name: 'ml-2', description: '' },
      { id: 'ml-3', name: 'Leads', description: '' },
    ]);

    const membersPage = await reader.listMessageListMembersPage({
      listId: 'ml-1',
      updatedAfter: '2026-12-01T00:00:00Z',
      cursor: 'c1',
      limit: 50,
    });
    expect(membersPage.records).toEqual([
      { id: 'm-1', listId: 'ml-1', personId: 'p-1', updatedAt: '2026-12-01T00:00:00Z' },
    ]);

    expect((await reader.listMappedListIdsForPeople([], ['ml-1'])).size).toBe(0);
    const mapped = await reader.listMappedListIdsForPeople(['p-1', 'p-2'], ['ml-1', 'ml-2']);
    expect(mapped.get('p-1')).toEqual(['ml-1', 'ml-2']);
    expect(mapped.get('p-2')).toEqual(['ml-1']);
  });

  it('finds active people by single/multiple emails, checks active list membership, and reads deleted person email', async () => {
    const { rest, core, reader } = makeDeps();

    expect(await reader.findActivePeopleIdsByEmail('   ')).toEqual([]);
    expect(await reader.hasActiveMemberForEmailInLists('a@example.com', [])).toBe(false);
    expect(await reader.fetchPersonEmailIncludingDeleted('')).toBeNull();
    expect((await reader.findActivePeopleIdsByEmails(['  '])).size).toBe(0);

    core.query
      .mockResolvedValueOnce({
        people: {
          edges: [
            { node: { id: 'p-1', emails: { primaryEmail: 'alice@example.com' } } },
            { node: { id: 'p-other', emails: { primaryEmail: 'other@example.com' } } },
          ],
          pageInfo: { hasNextPage: true, endCursor: 'ec-1' },
        },
      })
      .mockResolvedValueOnce({
        people: {
          edges: [{ node: { id: 'p-2', emails: { primaryEmail: 'ALICE@example.com' } } }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      })
      .mockResolvedValueOnce({
        people: {
          edges: [{ node: { id: 'p-1', emails: { primaryEmail: 'alice@example.com' } } }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      })
      .mockResolvedValueOnce({
        people: {
          edges: [
            { node: { id: 'p-1', emails: { primaryEmail: 'alice@example.com' } } },
            { node: { id: 'p-2', emails: { primaryEmail: 'bob@example.com' } } },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      });

    rest.get
      .mockResolvedValueOnce({ data: { messageListMembers: [{ id: 'mem-1' }] } })
      .mockResolvedValueOnce({
        data: { people: [{ id: 'p-del', emails: { primaryEmail: 'Gone@Example.com' } }] },
      })
      .mockResolvedValueOnce({ data: { people: [] } });

    expect(await reader.findActivePeopleIdsByEmail('Alice@Example.com')).toEqual([
      'p-1',
      'p-2',
    ]);
    expect(
      await reader.hasActiveMemberForEmailInLists('alice@example.com', ['ml-1']),
    ).toBe(true);
    expect(await reader.fetchPersonEmailIncludingDeleted('p-del')).toBe(
      'gone@example.com',
    );
    expect(await reader.fetchPersonEmailIncludingDeleted('p-none')).toBeNull();

    const byEmails = await reader.findActivePeopleIdsByEmails([
      'alice@example.com',
      'BOB@example.com',
    ]);
    expect(byEmails.get('alice@example.com')).toEqual(['p-1']);
    expect(byEmails.get('bob@example.com')).toEqual(['p-2']);
  });

  it('resolves timeline activity types, deduplicates existing ids, and handles batch create fallbacks', async () => {
    const { rest, metadata, reader } = makeDeps();

    expect((await reader.resolveActiveTimelineActivityTypeIds([])).size).toBe(0);

    metadata.query.mockResolvedValueOnce({
      timelineActivityTypes: [
        { id: 'tat-1', universalIdentifier: 'uid-sent', isActive: true },
        { id: 'tat-2', universalIdentifier: 'uid-off', isActive: false },
        { id: 'tat-3', universalIdentifier: 'uid-other', isActive: true },
      ],
    });
    const resolved = await reader.resolveActiveTimelineActivityTypeIds([
      'uid-sent',
      'uid-off',
    ]);
    expect(Array.from(resolved.entries())).toEqual([['uid-sent', 'tat-1']]);

    // Happy path batch create (with returned IDs + empty returned fallback)
    rest.post
      .mockResolvedValueOnce({
        data: { createTimelineActivities: [{ id: 'act-1' }] },
      })
      .mockResolvedValueOnce({
        data: { createTimelineActivities: [] },
      });

    const sampleRecord = (id: string) => ({
      id,
      timelineActivityTypeId: 'tat-1',
      targetPersonId: 'p-1',
      happensAt: '2026-12-01T10:00:00Z',
      properties: {},
    });

    const ok1 = await reader.createTimelineActivitiesBatch([sampleRecord('act-1')]);
    expect(ok1).toEqual({
      createdIds: ['act-1'],
      alreadyExistingIds: [],
      failedIds: [],
    });

    const ok2 = await reader.createTimelineActivitiesBatch([sampleRecord('act-2')]);
    expect(ok2).toEqual({
      createdIds: ['act-2'],
      alreadyExistingIds: [],
      failedIds: [],
    });

    // Batch failure -> falls back to existing check + per-item create + race recheck
    rest.post
      .mockRejectedValueOnce(new Error('batch conflict'))
      .mockResolvedValueOnce({ data: { id: 'act-new' } })
      .mockRejectedValueOnce(new Error('concurrent insert'))
      .mockRejectedValueOnce(new Error('missing person'));

    rest.get
      .mockResolvedValueOnce({
        data: { timelineActivities: [{ id: 'act-exists' }] },
        pageInfo: { hasNextPage: false, endCursor: null },
      })
      .mockResolvedValueOnce({
        data: { timelineActivities: [{ id: 'act-race' }] },
        pageInfo: { hasNextPage: false, endCursor: null },
      })
      .mockResolvedValueOnce({
        data: { timelineActivities: [] },
        pageInfo: { hasNextPage: false, endCursor: null },
      });

    const fallback = await reader.createTimelineActivitiesBatch([
      sampleRecord('act-exists'),
      sampleRecord('act-new'),
      sampleRecord('act-race'),
      sampleRecord('act-fail'),
    ]);
    expect(fallback).toEqual({
      createdIds: ['act-new'],
      alreadyExistingIds: ['act-exists', 'act-race'],
      failedIds: ['act-fail'],
    });
  });

  it('fetches timeline activity details and resolves front component id with caching', async () => {
    const { rest, metadata, reader } = makeDeps();

    expect(await reader.fetchTimelineActivityById('')).toBeNull();
    rest.get
      .mockResolvedValueOnce({
        data: { timelineActivity: { id: 'ta-1', targetPersonId: 'p-1' } },
      })
      .mockRejectedValueOnce(new Error('not found'));

    expect(await reader.fetchTimelineActivityById('ta-1')).toEqual({
      id: 'ta-1',
      targetPersonId: 'p-1',
    });
    expect(await reader.fetchTimelineActivityById('ta-missing')).toBeNull();

    expect(await reader.resolveFrontComponentIdByUid('')).toBeNull();
    metadata.query
      .mockResolvedValueOnce({
        frontComponents: [
          {
            id: 'fc-preview',
            universalIdentifier: EMAIL_PREVIEW_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
          },
        ],
      })
      .mockResolvedValueOnce({ frontComponents: [] });

    expect(
      await reader.resolveFrontComponentIdByUid(
        EMAIL_PREVIEW_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
      ),
    ).toBe('fc-preview');
    expect(await reader.resolveFrontComponentIdByUid('unknown-uid')).toBeNull();

    const customResolver = vi
      .fn()
      .mockResolvedValueOnce('fc-123')
      .mockRejectedValueOnce(new Error('boom'));
    expect(await resolvePreviewFrontComponentId({}, customResolver)).toBe('fc-123');
    expect(await resolvePreviewFrontComponentId({}, customResolver)).toBeNull();
  });

  it('drops unsafe filter IDs and rejects malformed filter timestamps', async () => {
    const { rest, reader } = makeDeps();
    expect(
      await reader.fetchPeopleByIds(['bad,id[in]:[1]', 'bad"quote'], DEFAULT_FIELD_MAPPING),
    ).toEqual([]);
    expect(
      await reader.fetchPersonEmailIncludingDeleted('bad"),or(id[is]:NOT_NULL'),
    ).toBeNull();
    expect(
      await reader.listMessageListMembersPage({ listId: 'bad"list' }),
    ).toEqual({ records: [], endCursor: null, hasNextPage: false });
    expect(rest.get).not.toHaveBeenCalled();

    await expect(
      reader.fetchPeoplePage(DEFAULT_FIELD_MAPPING, {
        updatedAfter: '2026-12-01",or(id[is]:NOT_NULL)',
      }),
    ).rejects.toThrow(/Invalid filter timestamp/);
  });
});
