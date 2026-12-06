import { CoreApiClient } from 'twenty-client-sdk/core';
import { RestApiClient } from 'twenty-client-sdk/rest';
import {
  RetryableLogicFunctionError,
  type RoutePayload,
} from 'twenty-sdk/logic-function';

import {
  assertPersonUpdatePermission,
  HttpRouteError,
  type PersonUpdateMetadataClientLike,
} from 'src/auth/authorize';
import { LIST_MEMBERSHIP_WORKER_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseApiError, NotifuseClient } from 'src/notifuse/client';
import {
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import {
  mapPersonToNotifuseContact,
  normalizeAndValidateEmail,
  type TwentyOpportunityRecord,
  type TwentyRecordMap,
} from 'src/sync/contact-mapper';
import {
  type EnqueueJobsFn,
} from 'src/sync/handlers';
import {
  getMappedFieldsByObject,
  parseFieldMappingJson,
  type FieldMappingConfig,
} from 'src/sync/mapping-schema';
import { makeSafeJobId } from 'src/sync/sync-lock';
import {
  DefaultTwentySyncReader,
  type TwentySyncReader,
} from 'src/sync/twenty-reader';

export type ListMembershipAction = 'subscribe' | 'remove';

export interface ListMembershipRequestBody {
  action?: unknown;
  listId?: unknown;
  filter?: unknown;
  preview?: unknown;
  skipDoubleOptIn?: unknown;
  expectedTotalCount?: unknown;
}

export interface ListMembershipWorkerPayload {
  action: ListMembershipAction;
  listId: string;
  filter: Record<string, unknown>;
  skipDoubleOptIn: boolean;
  runId: string;
  pageIndex: number;
  after?: string | null;
}

export interface SelectedPeoplePage {
  totalCount: number;
  people: Array<{ id: string; email: string | null }>;
  hasNextPage: boolean;
  endCursor: string | null;
}

export interface DelegatedPeopleQueryFn {
  (params: {
    filter: Record<string, unknown>;
    first: number;
    after?: string | null;
  }): Promise<SelectedPeoplePage>;
}

export interface ListMembershipDeps {
  env: Record<string, string | undefined>;
  querySelectedPeople: DelegatedPeopleQueryFn;
  reader: TwentySyncReader;
  enqueueJobs: EnqueueJobsFn;
  metadataClient?: PersonUpdateMetadataClientLike;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
  now?: () => number;
}

export const SUBSCRIBE_DIRECT_THRESHOLD = 200;
export const REMOVE_DIRECT_THRESHOLD = 25;
const REMOVE_CONCURRENCY = 5;
const WORKER_LIMITER = { max: 6, durationMs: 60_000 };

export const createDelegatedPeopleQuery = (
  coreClient: CoreApiClient = new CoreApiClient(),
): DelegatedPeopleQueryFn => {
  return async ({ filter, first, after }) => {
    const res = await coreClient.query({
      people: {
        __args: {
          filter: filter as never,
          first,
          ...(after ? { after } : {}),
        },
        totalCount: true,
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

    const edges = res.people?.edges ?? [];
    return {
      totalCount:
        typeof res.people?.totalCount === 'number'
          ? res.people.totalCount
          : edges.length,
      people: edges.map(
        ({
          node,
        }: {
          node: { id: string; emails?: { primaryEmail?: string | null } | null };
        }) => ({
          id: node.id,
          email: normalizeAndValidateEmail(node.emails?.primaryEmail),
        }),
      ),
      hasNextPage: Boolean(res.people?.pageInfo?.hasNextPage),
      endCursor: res.people?.pageInfo?.endCursor ?? null,
    };
  };
};

export const createDelegatedReader = (): TwentySyncReader =>
  new DefaultTwentySyncReader(new RestApiClient(), new CoreApiClient());

const runWithConcurrency = async <T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await fn(items[index] as T);
      }
    },
  );

  await Promise.all(workers);
  return results;
};

const hydrateAndImportForList = async (
  selectedPeople: Array<{ id: string; email: string | null }>,
  listId: string,
  mapping: FieldMappingConfig,
  reader: TwentySyncReader,
  client: NotifuseClient,
): Promise<{
  importedCount: number;
  failedCount: number;
  skippedWithoutEmail: number;
  membershipVerification: 'verified' | 'unverified' | 'none';
}> => {
  const validPeople = selectedPeople.filter((p) => p.email !== null);
  const skippedWithoutEmail = selectedPeople.length - validPeople.length;
  if (validPeople.length === 0) {
    return {
      importedCount: 0,
      failedCount: 0,
      skippedWithoutEmail,
      membershipVerification: 'none',
    };
  }

  const ids = validPeople.map((p) => p.id);
  const fullPeople = await reader.fetchPeopleByIds(ids, mapping);
  const { usesCompany, usesOpportunities } = getMappedFieldsByObject(mapping);

  const companyIds = fullPeople
    .map((p) => (typeof p.companyId === 'string' ? p.companyId : ''))
    .filter(Boolean);
  const companies = usesCompany
    ? await reader.fetchCompaniesByIds(companyIds, mapping)
    : new Map<string, TwentyRecordMap>();
  const opportunities = usesOpportunities
    ? await reader.fetchOpportunitiesForPeople(ids, companyIds)
    : [];

  const oppByPerson = new Map<string, TwentyOpportunityRecord[]>();
  const oppByCompany = new Map<string, TwentyOpportunityRecord[]>();
  for (const opp of opportunities) {
    if (opp.pointOfContactId) {
      const list = oppByPerson.get(opp.pointOfContactId) ?? [];
      list.push(opp);
      oppByPerson.set(opp.pointOfContactId, list);
    }
    if (opp.companyId) {
      const list = oppByCompany.get(opp.companyId) ?? [];
      list.push(opp);
      oppByCompany.set(opp.companyId, list);
    }
  }

  const contacts = fullPeople
    .map((person) => {
      const cid = typeof person.companyId === 'string' ? person.companyId : '';
      const pid = typeof person.id === 'string' ? person.id : '';
      return mapPersonToNotifuseContact(
        person,
        cid ? companies.get(cid) : undefined,
        [
          ...(pid ? (oppByPerson.get(pid) ?? []) : []),
          ...(cid ? (oppByCompany.get(cid) ?? []) : []),
        ],
        mapping,
      );
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  if (contacts.length === 0) {
    return {
      importedCount: 0,
      failedCount: 0,
      skippedWithoutEmail: selectedPeople.length,
      membershipVerification: 'none',
    };
  }

  const summary = await client.importContacts(contacts, [listId]);
  const succeededEmails = summary.operations
    .filter((op) => op.action === 'create' || op.action === 'update')
    .map((op) => op.email);

  let membershipVerification: 'verified' | 'unverified' | 'none' = 'none';
  if (succeededEmails.length > 0) {
    const sample =
      succeededEmails.length === 1
        ? [succeededEmails[0] as string]
        : [
            succeededEmails[0] as string,
            succeededEmails[succeededEmails.length - 1] as string,
          ];
    try {
      const checks = await Promise.all(
        sample.map((email) => client.getContactListByIds(email, listId)),
      );
      membershipVerification = checks.every((row) => row !== null)
        ? 'verified'
        : 'unverified';
    } catch {
      membershipVerification = 'unverified';
    }
  }

  return {
    importedCount: summary.created + summary.updated,
    failedCount: summary.failed,
    skippedWithoutEmail,
    membershipVerification,
  };
};

const removeBatchFromList = async (
  selectedPeople: Array<{ id: string; email: string | null }>,
  listId: string,
  client: NotifuseClient,
): Promise<{
  removedCount: number;
  skippedCount: number;
  skippedWithoutEmail: number;
  failedCount: number;
}> => {
  const uniqueEmails = Array.from(
    new Set(
      selectedPeople
        .map((p) => p.email)
        .filter((e): e is string => e !== null),
    ),
  );
  const skippedWithoutEmail = selectedPeople.filter((p) => p.email === null).length;

  let removedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  await runWithConcurrency(uniqueEmails, REMOVE_CONCURRENCY, async (email) => {
    try {
      const res = await client.removeContactFromList(email, listId);
      if (res.status === 'removed') removedCount += 1;
      else skippedCount += 1;
    } catch {
      failedCount += 1;
    }
  });

  return { removedCount, skippedCount, skippedWithoutEmail, failedCount };
};

export const handleListMembershipRoute = async (
  event: RoutePayload,
  deps: ListMembershipDeps,
) => {
  await assertPersonUpdatePermission(event, deps.metadataClient);

  const body = (event.body ?? {}) as ListMembershipRequestBody;
  if (body.action !== 'subscribe' && body.action !== 'remove') {
    throw new HttpRouteError(400, 'action must be "subscribe" or "remove"');
  }
  const action: ListMembershipAction = body.action;

  if (
    typeof body.listId !== 'string' ||
    !body.listId.trim() ||
    !/^[A-Za-z0-9]{1,32}$/.test(body.listId.trim())
  ) {
    throw new HttpRouteError(400, 'A valid alphanumeric listId is required');
  }
  const listId = body.listId.trim();

  if (
    !body.filter ||
    typeof body.filter !== 'object' ||
    Array.isArray(body.filter)
  ) {
    throw new HttpRouteError(
      400,
      'A valid selected records GraphQL filter is required',
    );
  }
  const filter = body.filter as Record<string, unknown>;
  const preview = body.preview === true;
  const skipDoubleOptIn = body.skipDoubleOptIn === true;

  const configResult = readNotifuseConfig(deps.env);
  if (!configResult.configured) {
    throw new HttpRouteError(400, 'Notifuse is not configured');
  }

  const client = deps.createClient
    ? deps.createClient(configResult.config)
    : new NotifuseClient(configResult.config);

  const list = await client.getList(listId);

  const firstPageSize = preview
    ? SUBSCRIBE_DIRECT_THRESHOLD
    : action === 'remove'
      ? REMOVE_DIRECT_THRESHOLD
      : SUBSCRIBE_DIRECT_THRESHOLD;

  const page = await deps.querySelectedPeople({
    filter,
    first: firstPageSize,
  });

  if (preview) {
    const sampledWithEmail = page.people.filter((p) => p.email !== null).length;
    const sampledWithoutEmail = page.people.length - sampledWithEmail;
    return {
      totalCount: page.totalCount,
      sampledCount: page.people.length,
      sampledWithEmail,
      sampledWithoutEmail,
      hasMore: page.hasNextPage,
      list: {
        id: list.id,
        name: list.name,
        isDoubleOptin: list.is_double_optin,
        isPublic: list.is_public,
      },
    };
  }

  if (action === 'subscribe' && list.is_double_optin && !skipDoubleOptIn) {
    throw new HttpRouteError(
      400,
      'This list uses double opt-in. Check "Skip double opt-in" to activate contacts directly.',
    );
  }

  if (
    typeof body.expectedTotalCount === 'number' &&
    body.expectedTotalCount !== page.totalCount
  ) {
    throw new HttpRouteError(
      409,
      `Selection changed (${body.expectedTotalCount} -> ${page.totalCount}). Please review and confirm again.`,
      { currentTotalCount: page.totalCount },
    );
  }

  if (page.totalCount === 0) {
    return { queued: false, totalCount: 0, action, listId };
  }

  const directThreshold =
    action === 'remove' ? REMOVE_DIRECT_THRESHOLD : SUBSCRIBE_DIRECT_THRESHOLD;

  if (!page.hasNextPage && page.totalCount <= directThreshold) {
    if (action === 'subscribe') {
      const mappingRes = parseFieldMappingJson(deps.env.FIELD_MAPPING_JSON);
      if (!mappingRes.ok) {
        throw new HttpRouteError(400, `Invalid field mapping: ${mappingRes.error}`);
      }
      const res = await hydrateAndImportForList(
        page.people,
        listId,
        mappingRes.config,
        deps.reader,
        client,
      );
      return {
        queued: false,
        action,
        listId,
        totalCount: page.totalCount,
        ...res,
      };
    }

    const res = await removeBatchFromList(page.people, listId, client);
    return {
      queued: false,
      action,
      listId,
      totalCount: page.totalCount,
      ...res,
    };
  }

  // Enqueue paginated background worker (inherits caller's delegated permissions).
  const runId = `lm_${(deps.now ?? Date.now)()}`;
  await deps.enqueueJobs({
    logicFunctionUniversalIdentifier: LIST_MEMBERSHIP_WORKER_UNIVERSAL_IDENTIFIER,
    jobs: [
      {
        jobId: makeSafeJobId('lm', runId, 'p0'),
        payload: {
          action,
          listId,
          filter,
          skipDoubleOptIn,
          runId,
          pageIndex: 0,
          after: null,
        } satisfies ListMembershipWorkerPayload,
      },
    ],
    retryLimit: 3,
    limiter: WORKER_LIMITER,
  });

  return {
    queued: true,
    action,
    listId,
    totalCount: page.totalCount,
    runId,
  };
};

export const handleListMembershipWorker = async (
  payload: ListMembershipWorkerPayload,
  deps: ListMembershipDeps,
) => {
  const configResult = readNotifuseConfig(deps.env);
  if (!configResult.configured) {
    return { skipped: 'not_configured' };
  }

  const client = deps.createClient
    ? deps.createClient(configResult.config)
    : new NotifuseClient(configResult.config);

  try {
    // Re-validate list availability before every batch.
    const list = await client.getList(payload.listId);
    if (
      payload.action === 'subscribe' &&
      list.is_double_optin &&
      !payload.skipDoubleOptIn
    ) {
      return { skipped: 'double_optin_not_confirmed' };
    }

    const pageSize =
      payload.action === 'remove'
        ? REMOVE_DIRECT_THRESHOLD
        : SUBSCRIBE_DIRECT_THRESHOLD;

    const page = await deps.querySelectedPeople({
      filter: payload.filter,
      first: pageSize,
      after: payload.after ?? null,
    });

    let outcome: Record<string, unknown>;
    if (payload.action === 'subscribe') {
      const mappingRes = parseFieldMappingJson(deps.env.FIELD_MAPPING_JSON);
      if (!mappingRes.ok) {
        throw new Error(`Invalid FIELD_MAPPING_JSON: ${mappingRes.error}`);
      }
      outcome = await hydrateAndImportForList(
        page.people,
        payload.listId,
        mappingRes.config,
        deps.reader,
        client,
      );
    } else {
      outcome = await removeBatchFromList(page.people, payload.listId, client);
    }

    if (page.hasNextPage && page.endCursor) {
      const nextPageIndex = payload.pageIndex + 1;
      await deps.enqueueJobs({
        logicFunctionUniversalIdentifier:
          LIST_MEMBERSHIP_WORKER_UNIVERSAL_IDENTIFIER,
        jobs: [
          {
            jobId: makeSafeJobId('lm', payload.runId, `p${nextPageIndex}`),
            payload: {
              ...payload,
              pageIndex: nextPageIndex,
              after: page.endCursor,
            } satisfies ListMembershipWorkerPayload,
          },
        ],
        retryLimit: 3,
        limiter: WORKER_LIMITER,
      });
    }

    return {
      ...outcome,
      hasNextPage: page.hasNextPage,
    };
  } catch (err) {
    if (err instanceof NotifuseApiError && err.isRetryable) {
      throw new RetryableLogicFunctionError(err.message);
    }
    throw err;
  }
};
