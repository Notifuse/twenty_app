import { createHash } from 'node:crypto';
import { CoreApiClient } from 'twenty-client-sdk/core';
import { MetadataApiClient } from 'twenty-client-sdk/metadata';
import { RestApiClient } from 'twenty-client-sdk/rest';

import { EMAIL_PREVIEW_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';

import {
  normalizeAndValidateEmail,
  type TwentyOpportunityRecord,
  type TwentyRecordMap,
} from 'src/sync/contact-mapper';
import {
  getMappedFieldsByObject,
  type FieldMappingConfig,
} from 'src/sync/mapping-schema';

export interface RestPageResponse<T> {
  records: T[];
  endCursor: string | null;
  hasNextPage: boolean;
  totalCount?: number;
}

export interface TwentyMessageListRecord {
  id: string;
  name: string;
  description: string;
}

export interface TwentyMessageListMemberRecord {
  id: string;
  listId: string;
  personId: string;
  updatedAt?: string | null;
}

export interface TimelineActivityCreateInput {
  id: string;
  timelineActivityTypeId: string;
  targetPersonId: string;
  happensAt: string;
  properties: Record<string, unknown>;
}

export interface TimelineActivityDetailRecord {
  id: string;
  happensAt?: string | null;
  targetPersonId?: string | null;
  timelineActivityTypeId?: string | null;
  timelineActivityTypeSnapshot?: {
    universalIdentifier?: string | null;
    name?: string | null;
    label?: string | null;
    icon?: string | null;
  } | null;
  properties?: Record<string, unknown> | null;
}

export interface TwentySyncReader {
  fetchPeopleByIds(ids: string[], config: FieldMappingConfig): Promise<TwentyRecordMap[]>;
  fetchPeoplePage(
    config: FieldMappingConfig,
    opts?: { cursor?: string | null; updatedAfter?: string | null; limit?: number },
  ): Promise<RestPageResponse<TwentyRecordMap>>;
  fetchPeopleByCompanyIds(
    companyIds: string[],
    config: FieldMappingConfig,
    opts?: { cursor?: string | null; limit?: number },
  ): Promise<RestPageResponse<TwentyRecordMap>>;
  /** Reads nothing when the contact mapping uses no Company field, unless `always` is set. */
  fetchCompaniesByIds(
    ids: string[],
    config: FieldMappingConfig,
    opts?: { always?: boolean },
  ): Promise<Map<string, TwentyRecordMap>>;
  fetchCompaniesPage(opts?: {
    cursor?: string | null;
    updatedAfter?: string | null;
  }): Promise<RestPageResponse<TwentyRecordMap>>;
  fetchOpportunitiesForPeople(
    personIds: string[],
    companyIds: string[],
  ): Promise<TwentyOpportunityRecord[]>;
  fetchUpdatedCompanyIds(
    updatedAfter: string,
    cursor?: string | null,
  ): Promise<RestPageResponse<string>>;
  fetchUpdatedOpportunityRefs(
    updatedAfter: string,
    cursor?: string | null,
  ): Promise<
    RestPageResponse<{ pointOfContactId?: string | null; companyId?: string | null }>
  >;
  hasOtherActivePersonWithEmail(
    email: string,
    excludePersonId: string,
  ): Promise<boolean>;
  listMessageLists?(): Promise<TwentyMessageListRecord[]>;
  listMessageListMembersPage?(opts: {
    listId: string;
    updatedAfter?: string | null;
    cursor?: string | null;
    limit?: number;
  }): Promise<RestPageResponse<TwentyMessageListMemberRecord>>;
  listMappedListIdsForPeople?(
    personIds: string[],
    mappedTwentyListIds: string[],
  ): Promise<Map<string, string[]>>;
  findActivePeopleIdsByEmail?(email: string): Promise<string[]>;
  findActivePeopleIdsByEmails?(emails: string[]): Promise<Map<string, string[]>>;
  resolveActiveTimelineActivityTypeIds?(
    universalIdentifiers: string[],
  ): Promise<Map<string, string>>;
  findExistingTimelineActivityIds?(ids: string[]): Promise<Set<string>>;
  createTimelineActivitiesBatch?(
    records: TimelineActivityCreateInput[],
  ): Promise<{ createdIds: string[]; alreadyExistingIds: string[]; failedIds: string[] }>;
  fetchTimelineActivityById?(id: string): Promise<TimelineActivityDetailRecord | null>;
  resolveFrontComponentIdByUid?(universalIdentifier: string): Promise<string | null>;
  hasActiveMemberForEmailInLists?(
    email: string,
    twentyListIds: string[],
  ): Promise<boolean>;
  fetchPersonEmailIncludingDeleted?(personId: string): Promise<string | null>;
}

const PERSON_ID_CHUNK_SIZE = 50;
const EMAIL_LOOKUP_CHUNK_SIZE = 25;
const TIMELINE_ID_LOOKUP_CHUNK_SIZE = 100;
const TIMELINE_CREATE_BATCH_SIZE = 50;
const RELATION_ID_CHUNK_SIZE = 40;
const REST_PAGE_LIMIT = 200;
const TIMELINE_DETAIL_FIELDS =
  'id,happensAt,targetPerson,timelineActivityTypeId,timelineActivityTypeSnapshot,properties';

const SAFE_FILTER_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_FILTER_TIMESTAMP_REGEX = /^[0-9TZ:+.-]{1,64}$/i;

const sanitizeFilterId = (raw: string): string | null => {
  const trimmed = raw.trim();
  return SAFE_FILTER_ID_REGEX.test(trimmed) ? trimmed : null;
};

const assertSafeTimestamp = (raw: string): string => {
  const trimmed = raw.trim();
  if (!SAFE_FILTER_TIMESTAMP_REGEX.test(trimmed)) {
    throw new Error('Invalid filter timestamp');
  }
  return trimmed;
};

const chunkUniqueStrings = (values: string[], size: number): string[][] => {
  const unique = Array.from(new Set(values.filter(Boolean)));
  const out: string[][] = [];
  for (let i = 0; i < unique.length; i += size) {
    out.push(unique.slice(i, i + size));
  }
  return out;
};

const chunkIds = (ids: string[], size: number): string[][] => {
  const safeIds = ids
    .map((id) => sanitizeFilterId(id))
    .filter((id): id is string => id !== null);
  return chunkUniqueStrings(safeIds, size);
};

const escapeIlike = (value: string): string =>
  value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');

interface RawRestListEnvelope {
  data?: Record<string, unknown>;
  pageInfo?: {
    hasNextPage?: boolean;
    endCursor?: string | null;
  };
  totalCount?: number;
}

const extractRestRecords = <T>(
  envelope: RawRestListEnvelope,
  key: string,
): RestPageResponse<T> => {
  const list = envelope.data?.[key];
  return {
    records: Array.isArray(list) ? (list as T[]) : [],
    hasNextPage: Boolean(envelope.pageInfo?.hasNextPage),
    endCursor: envelope.pageInfo?.endCursor ?? null,
    totalCount: envelope.totalCount,
  };
};

export class DefaultTwentySyncReader implements TwentySyncReader {
  private readonly rest: RestApiClient;
  private readonly core: CoreApiClient;
  private readonly metadata: MetadataApiClient;

  constructor(
    rest: RestApiClient = new RestApiClient({ runAs: 'application' }),
    core: CoreApiClient = new CoreApiClient({ runAs: 'application' }),
    metadata: MetadataApiClient = new MetadataApiClient({ runAs: 'application' }),
  ) {
    this.rest = rest;
    this.core = core;
    this.metadata = metadata;
  }

  async fetchPeopleByIds(
    ids: string[],
    _config: FieldMappingConfig,
  ): Promise<TwentyRecordMap[]> {
    const results: TwentyRecordMap[] = [];
    for (const group of chunkIds(ids, PERSON_ID_CHUNK_SIZE)) {
      const res = await this.rest.get<RawRestListEnvelope>('/rest/people', {
        query: {
          depth: 0,
          limit: group.length,
          filter: `id[in]:[${group.join(',')}]`,
        },
      });
      results.push(...extractRestRecords<TwentyRecordMap>(res, 'people').records);
    }
    return results;
  }

  async fetchPeoplePage(
    _config: FieldMappingConfig,
    opts: { cursor?: string | null; updatedAfter?: string | null; limit?: number } = {},
  ): Promise<RestPageResponse<TwentyRecordMap>> {
    const res = await this.rest.get<RawRestListEnvelope>('/rest/people', {
      query: {
        depth: 0,
        limit: opts.limit ?? REST_PAGE_LIMIT,
        ...(opts.cursor ? { starting_after: opts.cursor } : {}),
        ...(opts.updatedAfter
          ? { filter: `updatedAt[gte]:"${assertSafeTimestamp(opts.updatedAfter)}"` }
          : {}),
      },
    });
    return extractRestRecords<TwentyRecordMap>(res, 'people');
  }

  async fetchPeopleByCompanyIds(
    companyIds: string[],
    _config: FieldMappingConfig,
    opts: { cursor?: string | null; limit?: number } = {},
  ): Promise<RestPageResponse<TwentyRecordMap>> {
    const unique = Array.from(
      new Set(
        companyIds
          .map((id) => sanitizeFilterId(id))
          .filter((id): id is string => id !== null),
      ),
    );
    if (unique.length === 0) {
      return { records: [], endCursor: null, hasNextPage: false };
    }
    const res = await this.rest.get<RawRestListEnvelope>('/rest/people', {
      query: {
        depth: 0,
        limit: opts.limit ?? REST_PAGE_LIMIT,
        filter: `companyId[in]:[${unique.join(',')}]`,
        ...(opts.cursor ? { starting_after: opts.cursor } : {}),
      },
    });
    return extractRestRecords<TwentyRecordMap>(res, 'people');
  }

  async fetchCompaniesByIds(
    ids: string[],
    config: FieldMappingConfig,
    opts: { always?: boolean } = {},
  ): Promise<Map<string, TwentyRecordMap>> {
    const { usesCompany } = getMappedFieldsByObject(config);
    const map = new Map<string, TwentyRecordMap>();
    if (!usesCompany && !opts.always) return map;

    for (const group of chunkIds(ids, PERSON_ID_CHUNK_SIZE)) {
      const res = await this.rest.get<RawRestListEnvelope>('/rest/companies', {
        query: {
          depth: 0,
          limit: group.length,
          filter: `id[in]:[${group.join(',')}]`,
        },
      });
      for (const company of extractRestRecords<TwentyRecordMap>(res, 'companies').records) {
        if (typeof company.id === 'string') {
          map.set(company.id, company);
        }
      }
    }
    return map;
  }

  async fetchCompaniesPage(
    opts: { cursor?: string | null; updatedAfter?: string | null } = {},
  ): Promise<RestPageResponse<TwentyRecordMap>> {
    const res = await this.rest.get<RawRestListEnvelope>('/rest/companies', {
      query: {
        depth: 0,
        limit: REST_PAGE_LIMIT,
        ...(opts.cursor ? { starting_after: opts.cursor } : {}),
        ...(opts.updatedAfter
          ? { filter: `updatedAt[gte]:"${assertSafeTimestamp(opts.updatedAfter)}"` }
          : {}),
      },
    });
    return extractRestRecords<TwentyRecordMap>(res, 'companies');
  }

  private async fetchOpportunitiesByFilter(
    filter: string,
  ): Promise<TwentyOpportunityRecord[]> {
    const out: TwentyOpportunityRecord[] = [];
    let cursor: string | null = null;
    const maxPages = 20;

    for (let page = 0; page < maxPages; page += 1) {
      const res: RawRestListEnvelope = await this.rest.get<RawRestListEnvelope>(
        '/rest/opportunities',
        {
          query: {
            depth: 0,
            limit: REST_PAGE_LIMIT,
            filter,
            ...(cursor ? { starting_after: cursor } : {}),
          },
        },
      );
      const extracted: {
        records: TwentyOpportunityRecord[];
        hasNextPage: boolean;
        endCursor: string | null;
      } = extractRestRecords<TwentyOpportunityRecord>(res, 'opportunities');
      out.push(...extracted.records);
      if (!extracted.hasNextPage || !extracted.endCursor) {
        break;
      }
      cursor = extracted.endCursor;
    }

    return out;
  }

  async fetchOpportunitiesForPeople(
    personIds: string[],
    companyIds: string[],
  ): Promise<TwentyOpportunityRecord[]> {
    const byId = new Map<string, TwentyOpportunityRecord>();

    for (const group of chunkIds(personIds, RELATION_ID_CHUNK_SIZE)) {
      const rows = await this.fetchOpportunitiesByFilter(
        `pointOfContactId[in]:[${group.join(',')}]`,
      );
      for (const row of rows) {
        if (row.id) byId.set(row.id, row);
      }
    }

    for (const group of chunkIds(companyIds, RELATION_ID_CHUNK_SIZE)) {
      const rows = await this.fetchOpportunitiesByFilter(
        `companyId[in]:[${group.join(',')}]`,
      );
      for (const row of rows) {
        if (row.id) byId.set(row.id, row);
      }
    }

    return Array.from(byId.values());
  }

  async fetchUpdatedCompanyIds(
    updatedAfter: string,
    cursor?: string | null,
  ): Promise<RestPageResponse<string>> {
    const res = await this.rest.get<RawRestListEnvelope>('/rest/companies', {
      query: {
        depth: 0,
        limit: REST_PAGE_LIMIT,
        fields: 'id',
        filter: `updatedAt[gte]:"${assertSafeTimestamp(updatedAfter)}"`,
        ...(cursor ? { starting_after: cursor } : {}),
      },
    });
    const extracted = extractRestRecords<{ id?: string }>(res, 'companies');
    return {
      records: extracted.records
        .map((c) => c.id)
        .filter((id): id is string => typeof id === 'string'),
      endCursor: extracted.endCursor,
      hasNextPage: extracted.hasNextPage,
    };
  }

  async fetchUpdatedOpportunityRefs(
    updatedAfter: string,
    cursor?: string | null,
  ): Promise<
    RestPageResponse<{ pointOfContactId?: string | null; companyId?: string | null }>
  > {
    const res = await this.rest.get<RawRestListEnvelope>('/rest/opportunities', {
      query: {
        depth: 0,
        limit: REST_PAGE_LIMIT,
        filter: `updatedAt[gte]:"${assertSafeTimestamp(updatedAfter)}"`,
        ...(cursor ? { starting_after: cursor } : {}),
      },
    });
    return extractRestRecords<{
      pointOfContactId?: string | null;
      companyId?: string | null;
    }>(res, 'opportunities');
  }

  async hasOtherActivePersonWithEmail(
    email: string,
    excludePersonId: string,
  ): Promise<boolean> {
    const normalized = email.trim().toLowerCase();
    const escaped = escapeIlike(normalized);
    const { people } = await this.core.query({
      people: {
        __args: {
          filter: { emails: { primaryEmail: { ilike: escaped } } },
          first: 20,
        },
        edges: {
          node: {
            id: true,
            emails: { primaryEmail: true },
          },
        },
      },
    });

    for (const edge of people?.edges ?? []) {
      const node = edge.node;
      const nodeEmail = node.emails?.primaryEmail?.trim().toLowerCase() ?? '';
      if (nodeEmail === normalized && node.id !== excludePersonId) {
        return true;
      }
    }
    return false;
  }

  async listMessageLists(): Promise<TwentyMessageListRecord[]> {
    const out: TwentyMessageListRecord[] = [];
    let cursor: string | null = null;
    const maxPages = 50;

    for (let page = 0; page < maxPages; page += 1) {
      const res: RawRestListEnvelope = await this.rest.get<RawRestListEnvelope>(
        '/rest/messageLists',
        {
          query: {
            depth: 0,
            limit: REST_PAGE_LIMIT,
            ...(cursor ? { starting_after: cursor } : {}),
          },
        },
      );
      const extracted = extractRestRecords<{
        id?: string;
        name?: string | null;
        description?: string | null;
      }>(res, 'messageLists');

      for (const row of extracted.records) {
        if (typeof row.id === 'string' && row.id) {
          out.push({
            id: row.id,
            name: typeof row.name === 'string' && row.name.trim() ? row.name.trim() : row.id,
            description: typeof row.description === 'string' ? row.description : '',
          });
        }
      }

      if (!extracted.hasNextPage || !extracted.endCursor) {
        break;
      }
      cursor = extracted.endCursor;
    }

    return out;
  }

  async listMessageListMembersPage(opts: {
    listId: string;
    updatedAfter?: string | null;
    cursor?: string | null;
    limit?: number;
  }): Promise<RestPageResponse<TwentyMessageListMemberRecord>> {
    const safeListId = sanitizeFilterId(opts.listId);
    if (!safeListId) {
      return { records: [], endCursor: null, hasNextPage: false };
    }
    const filter = opts.updatedAfter
      ? `and(listId[eq]:"${safeListId}",updatedAt[gte]:"${assertSafeTimestamp(opts.updatedAfter)}")`
      : `listId[eq]:"${safeListId}"`;

    const res = await this.rest.get<RawRestListEnvelope>('/rest/messageListMembers', {
      query: {
        depth: 0,
        limit: opts.limit ?? REST_PAGE_LIMIT,
        filter,
        ...(opts.cursor ? { starting_after: opts.cursor } : {}),
      },
    });
    const extracted = extractRestRecords<{
      id?: string;
      listId?: string;
      personId?: string;
      updatedAt?: string | null;
    }>(res, 'messageListMembers');

    return {
      records: extracted.records
        .filter(
          (row): row is TwentyMessageListMemberRecord =>
            typeof row.id === 'string' &&
            typeof row.listId === 'string' &&
            typeof row.personId === 'string',
        )
        .map((row) => ({
          id: row.id,
          listId: row.listId,
          personId: row.personId,
          updatedAt: row.updatedAt ?? null,
        })),
      endCursor: extracted.endCursor,
      hasNextPage: extracted.hasNextPage,
      totalCount: extracted.totalCount,
    };
  }

  async listMappedListIdsForPeople(
    personIds: string[],
    mappedTwentyListIds: string[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, Set<string>>();
    const uniquePeople = Array.from(new Set(personIds.filter(Boolean)));
    const uniqueLists = Array.from(new Set(mappedTwentyListIds.filter(Boolean)));
    if (uniquePeople.length === 0 || uniqueLists.length === 0) {
      return new Map();
    }

    for (const pGroup of chunkIds(uniquePeople, PERSON_ID_CHUNK_SIZE)) {
      for (const lGroup of chunkIds(uniqueLists, RELATION_ID_CHUNK_SIZE)) {
        const filter = `and(personId[in]:[${pGroup.join(',')}],listId[in]:[${lGroup.join(',')}])`;
        let cursor: string | null = null;
        const maxPages = 20;

        for (let page = 0; page < maxPages; page += 1) {
          const res: RawRestListEnvelope = await this.rest.get<RawRestListEnvelope>(
            '/rest/messageListMembers',
            {
              query: {
                depth: 0,
                limit: REST_PAGE_LIMIT,
                filter,
                ...(cursor ? { starting_after: cursor } : {}),
              },
            },
          );
          const extracted = extractRestRecords<{
            listId?: string;
            personId?: string;
          }>(res, 'messageListMembers');

          for (const row of extracted.records) {
            if (typeof row.personId === 'string' && typeof row.listId === 'string') {
              const set = result.get(row.personId) ?? new Set<string>();
              set.add(row.listId);
              result.set(row.personId, set);
            }
          }

          if (!extracted.hasNextPage || !extracted.endCursor) {
            break;
          }
          cursor = extracted.endCursor;
        }
      }
    }

    const out = new Map<string, string[]>();
    for (const [pid, listSet] of result.entries()) {
      out.set(pid, Array.from(listSet));
    }
    return out;
  }

  async findActivePeopleIdsByEmail(email: string): Promise<string[]> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return [];

    const escaped = escapeIlike(normalized);
    const ids = new Set<string>();
    let after: string | undefined;
    const maxPages = 10;

    for (let page = 0; page < maxPages; page += 1) {
      const { people } = await this.core.query({
        people: {
          __args: {
            filter: { emails: { primaryEmail: { ilike: escaped } } },
            first: REST_PAGE_LIMIT,
            ...(after ? { after } : {}),
          },
          edges: {
            node: {
              id: true,
              emails: { primaryEmail: true },
            },
          },
          pageInfo: {
            hasNextPage: true,
            endCursor: true,
          },
        },
      });

      for (const edge of people?.edges ?? []) {
        const node = edge.node;
        const nodeEmail = node.emails?.primaryEmail?.trim().toLowerCase() ?? '';
        if (nodeEmail === normalized && typeof node.id === 'string') {
          ids.add(node.id);
        }
      }

      if (!people?.pageInfo?.hasNextPage || !people?.pageInfo?.endCursor) {
        break;
      }
      after = people.pageInfo.endCursor;
    }

    return Array.from(ids);
  }

  async hasActiveMemberForEmailInLists(
    email: string,
    twentyListIds: string[],
  ): Promise<boolean> {
    const uniqueLists = Array.from(new Set(twentyListIds.filter(Boolean)));
    if (uniqueLists.length === 0) return false;

    const activePersonIds = await this.findActivePeopleIdsByEmail(email);
    if (activePersonIds.length === 0) return false;

    for (const pGroup of chunkIds(activePersonIds, PERSON_ID_CHUNK_SIZE)) {
      for (const lGroup of chunkIds(uniqueLists, RELATION_ID_CHUNK_SIZE)) {
        const res = await this.rest.get<RawRestListEnvelope>('/rest/messageListMembers', {
          query: {
            depth: 0,
            limit: 1,
            filter: `and(personId[in]:[${pGroup.join(',')}],listId[in]:[${lGroup.join(',')}])`,
          },
        });
        const extracted = extractRestRecords<{ id?: string }>(res, 'messageListMembers');
        if (extracted.records.length > 0) {
          return true;
        }
      }
    }

    return false;
  }

  async fetchPersonEmailIncludingDeleted(personId: string): Promise<string | null> {
    const safePersonId = sanitizeFilterId(personId);
    if (!safePersonId) return null;
    const res = await this.rest.get<RawRestListEnvelope>('/rest/people', {
      query: {
        depth: 0,
        limit: 1,
        filter: `and(id[eq]:"${safePersonId}",or(deletedAt[is]:NULL,deletedAt[is]:NOT_NULL))`,
      },
    });
    const person = extractRestRecords<TwentyRecordMap>(res, 'people').records[0];
    if (!person) return null;
    const emails = person.emails as Record<string, unknown> | undefined;
    return normalizeAndValidateEmail(emails?.primaryEmail);
  }

  async findActivePeopleIdsByEmails(
    emails: string[],
  ): Promise<Map<string, string[]>> {
    const normalized = Array.from(
      new Set(
        emails
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    const matches = new Map<string, Set<string>>();
    if (normalized.length === 0) {
      return new Map();
    }

    const wantedSet = new Set(normalized);
    for (const chunk of chunkUniqueStrings(normalized, EMAIL_LOOKUP_CHUNK_SIZE)) {
      const orFilter = chunk.map((email) => ({
        emails: { primaryEmail: { ilike: escapeIlike(email) } },
      }));
      let after: string | undefined;
      const maxPages = 10;

      for (let page = 0; page < maxPages; page += 1) {
        const { people } = await this.core.query({
          people: {
            __args: {
              filter: orFilter.length === 1 ? orFilter[0] : { or: orFilter },
              first: REST_PAGE_LIMIT,
              ...(after ? { after } : {}),
            },
            edges: {
              node: {
                id: true,
                emails: { primaryEmail: true },
              },
            },
            pageInfo: {
              hasNextPage: true,
              endCursor: true,
            },
          },
        });

        for (const edge of people?.edges ?? []) {
          const node = edge.node;
          const nodeEmail = node.emails?.primaryEmail?.trim().toLowerCase() ?? '';
          if (wantedSet.has(nodeEmail) && typeof node.id === 'string') {
            const set = matches.get(nodeEmail) ?? new Set<string>();
            set.add(node.id);
            matches.set(nodeEmail, set);
          }
        }

        if (!people?.pageInfo?.hasNextPage || !people?.pageInfo?.endCursor) {
          break;
        }
        after = people.pageInfo.endCursor;
      }
    }

    const out = new Map<string, string[]>();
    for (const [email, idSet] of matches.entries()) {
      out.set(email, Array.from(idSet));
    }
    return out;
  }

  async resolveActiveTimelineActivityTypeIds(
    universalIdentifiers: string[],
  ): Promise<Map<string, string>> {
    const wanted = new Set(universalIdentifiers.filter(Boolean));
    const map = new Map<string, string>();
    if (wanted.size === 0) return map;

    const { timelineActivityTypes } = await this.metadata.query({
      timelineActivityTypes: {
        id: true,
        universalIdentifier: true,
        isActive: true,
      },
    });

    for (const item of timelineActivityTypes ?? []) {
      if (
        item &&
        item.isActive !== false &&
        typeof item.universalIdentifier === 'string' &&
        typeof item.id === 'string' &&
        wanted.has(item.universalIdentifier)
      ) {
        map.set(item.universalIdentifier, item.id);
      }
    }
    return map;
  }

  async findExistingTimelineActivityIds(ids: string[]): Promise<Set<string>> {
    const existing = new Set<string>();
    for (const chunk of chunkIds(ids, TIMELINE_ID_LOOKUP_CHUNK_SIZE)) {
      let cursor: string | null = null;
      const maxPages = 5;

      for (let page = 0; page < maxPages; page += 1) {
        const res: RawRestListEnvelope = await this.rest.get<RawRestListEnvelope>(
          '/rest/timelineActivities',
          {
            query: {
              depth: 0,
              fields: 'id',
              limit: REST_PAGE_LIMIT,
              filter: `id[in]:[${chunk.join(',')}]`,
              ...(cursor ? { starting_after: cursor } : {}),
            },
          },
        );
        const extracted = extractRestRecords<{ id?: string }>(
          res,
          'timelineActivities',
        );
        for (const row of extracted.records) {
          if (typeof row.id === 'string') {
            existing.add(row.id);
          }
        }
        if (!extracted.hasNextPage || !extracted.endCursor) {
          break;
        }
        cursor = extracted.endCursor;
      }
    }
    return existing;
  }

  async createTimelineActivitiesBatch(
    records: TimelineActivityCreateInput[],
  ): Promise<{
    createdIds: string[];
    alreadyExistingIds: string[];
    failedIds: string[];
  }> {
    const createdIds: string[] = [];
    const alreadyExistingIds: string[] = [];
    const failedIds: string[] = [];

    for (let i = 0; i < records.length; i += TIMELINE_CREATE_BATCH_SIZE) {
      const batch = records.slice(i, i + TIMELINE_CREATE_BATCH_SIZE);
      if (batch.length === 0) continue;

      try {
        const res = await this.rest.post<{
          data?: { createTimelineActivities?: Array<{ id?: string }> };
        }>('/rest/batch/timelineActivities', batch, {
          query: { fields: 'id' },
        });
        const returned = res.data?.createTimelineActivities ?? [];
        if (returned.length > 0) {
          for (const item of returned) {
            if (typeof item.id === 'string') {
              createdIds.push(item.id);
            }
          }
        } else {
          for (const item of batch) {
            createdIds.push(item.id);
          }
        }
      } catch {
        // Batch failed (for example, a concurrent duplicate PK conflict or a
        // Person hard-deleted mid-run). Re-check existing IDs and insert the
        // remaining rows one by one so one bad row cannot drop the chunk.
        const existingNow = await this.findExistingTimelineActivityIds(
          batch.map((item) => item.id),
        );
        for (const item of batch) {
          if (existingNow.has(item.id)) {
            alreadyExistingIds.push(item.id);
            continue;
          }
          try {
            await this.rest.post('/rest/timelineActivities', item, {
              query: { fields: 'id' },
            });
            createdIds.push(item.id);
          } catch {
            const rechecked = await this.findExistingTimelineActivityIds([item.id]);
            if (rechecked.has(item.id)) {
              alreadyExistingIds.push(item.id);
            } else {
              failedIds.push(item.id);
            }
          }
        }
      }
    }

    return { createdIds, alreadyExistingIds, failedIds };
  }

  async fetchTimelineActivityById(
    id: string,
  ): Promise<TimelineActivityDetailRecord | null> {
    if (!id) return null;
    try {
      const res = await this.rest.get<{
        data?: { timelineActivity?: TimelineActivityDetailRecord | null };
      }>(`/rest/timelineActivities/${encodeURIComponent(id)}`, {
        query: {
          depth: 0,
          fields: TIMELINE_DETAIL_FIELDS,
        },
      });
      return res.data?.timelineActivity ?? null;
    } catch {
      return null;
    }
  }

  async resolveFrontComponentIdByUid(
    universalIdentifier: string,
  ): Promise<string | null> {
    if (!universalIdentifier) return null;
    const { frontComponents } = await this.metadata.query({
      frontComponents: {
        id: true,
        universalIdentifier: true,
      },
    });
    for (const item of frontComponents ?? []) {
      if (
        item &&
        item.universalIdentifier === universalIdentifier &&
        typeof item.id === 'string' &&
        item.id
      ) {
        return item.id;
      }
    }
    return null;
  }
}

const PREVIEW_FRONT_COMPONENT_CACHE_TTL_MS = 60_000;
const previewFrontComponentIdCache = new Map<
  string,
  { id: string; expiresAt: number }
>();

const buildFrontComponentCacheKey = (
  env: Record<string, string | undefined>,
  universalIdentifier: string,
): string | null => {
  const token = env.TWENTY_APP_APPLICATION_ACCESS_TOKEN?.trim();
  const apiUrl = (
    env.TWENTY_INTERNAL_API_URL ||
    env.TWENTY_API_URL ||
    ''
  ).trim();
  if (!token) return null;
  const tokenHash = createHash('sha256').update(token).digest('hex').slice(0, 16);
  const appId = (env.APPLICATION_ID ?? '').trim();
  return `${appId}|${apiUrl}|${tokenHash}|${universalIdentifier}`;
};

export const clearPreviewFrontComponentIdCache = (): void => {
  previewFrontComponentIdCache.clear();
};

export const resolvePreviewFrontComponentId = async (
  env: Record<string, string | undefined> = process.env,
  resolver?: (universalIdentifier: string) => Promise<string | null>,
): Promise<string | null> => {
  const uid = EMAIL_PREVIEW_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER;
  const cacheKey = resolver ? null : buildFrontComponentCacheKey(env, uid);

  if (cacheKey) {
    const cached = previewFrontComponentIdCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.id;
    }
    previewFrontComponentIdCache.delete(cacheKey);
  }

  try {
    const resolved = resolver
      ? await resolver(uid)
      : await new DefaultTwentySyncReader().resolveFrontComponentIdByUid(uid);
    if (resolved && cacheKey) {
      if (previewFrontComponentIdCache.size > 64) {
        previewFrontComponentIdCache.clear();
      }
      previewFrontComponentIdCache.set(cacheKey, {
        id: resolved,
        expiresAt: Date.now() + PREVIEW_FRONT_COMPONENT_CACHE_TTL_MS,
      });
    }
    return resolved ?? null;
  } catch {
    return null;
  }
};
