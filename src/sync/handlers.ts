import { RetryableLogicFunctionError } from 'twenty-sdk/logic-function';

import {
  SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';
import { NotifuseApiError, NotifuseClient } from 'src/notifuse/client';
import { readBooleanVar, readNotifuseConfig } from 'src/notifuse/config';
import { type NotifuseContactInput } from 'src/notifuse/types';
import {
  mapPersonToNotifuseContact,
  normalizeAndValidateEmail,
  type TwentyOpportunityRecord,
  type TwentyRecordMap,
} from 'src/sync/contact-mapper';
import {
  getMappedFieldsByObject,
  parseFieldMappingJson,
  type FieldMappingConfig,
} from 'src/sync/mapping-schema';
import {
  finishSyncRun,
  makeSafeJobId,
  readSyncStatus,
  startSyncRun,
  updateSyncHeartbeat,
  type KvStoreLike,
} from 'src/sync/sync-lock';
import { type TwentySyncReader } from 'src/sync/twenty-reader';

export interface EnqueueJobsFn {
  (input: {
    logicFunctionUniversalIdentifier: string;
    jobs: Array<{ payload: Record<string, unknown>; jobId?: string }>;
    retryLimit?: number;
    limiter?: { max: number; durationMs: number };
  }): Promise<unknown>;
}

export interface SyncRuntimeDeps {
  env: Record<string, string | undefined>;
  reader: TwentySyncReader;
  kv: KvStoreLike;
  enqueueJobs: EnqueueJobsFn;
  createNotifuseClient?: (config: {
    apiUrl: string;
    consoleUrl: string;
    workspaceId: string;
    apiKey: string;
  }) => NotifuseClient;
  now?: () => number;
}

export interface SyncPagePayload {
  mode: 'full' | 'incremental' | 'company';
  runId: string;
  mappingRevision: number;
  pageIndex: number;
  cursor?: string | null;
  updatedAfter?: string | null;
  advanceNightlyCursorTo?: string | null;
  companyIds?: string[];
}

export const SYNC_WORKER_LIMITER = { max: 6, durationMs: 60_000 };
const COMPANY_BATCH_PER_JOB = 25;
const NIGHTLY_DEFAULT_WINDOW_MS = 25 * 60 * 60 * 1000;
const NIGHTLY_OVERLAP_MS = 5 * 60 * 1000;

export const loadSyncRuntime = (
  deps: SyncRuntimeDeps,
  opts: { requireSyncEnabled?: boolean } = {},
):
  | {
      ready: false;
      reason: string;
    }
  | {
      ready: true;
      client: NotifuseClient;
      mapping: FieldMappingConfig;
      deleteEnabled: boolean;
    } => {
  if (
    opts.requireSyncEnabled !== false &&
    !readBooleanVar(deps.env.CONTACT_SYNC_ENABLED)
  ) {
    return { ready: false, reason: 'sync_disabled' };
  }

  const configResult = readNotifuseConfig(deps.env);
  if (!configResult.configured) {
    return { ready: false, reason: 'not_configured' };
  }

  const mappingResult = parseFieldMappingJson(deps.env.FIELD_MAPPING_JSON);
  if (!mappingResult.ok) {
    throw new Error(`Invalid FIELD_MAPPING_JSON: ${mappingResult.error}`);
  }

  const client = deps.createNotifuseClient
    ? deps.createNotifuseClient(configResult.config)
    : new NotifuseClient(configResult.config);

  return {
    ready: true,
    client,
    mapping: mappingResult.config,
    deleteEnabled: readBooleanVar(deps.env.SYNC_DELETE_ENABLED),
  };
};

export const syncPeopleRecords = async (
  people: TwentyRecordMap[],
  mapping: FieldMappingConfig,
  reader: TwentySyncReader,
  client: NotifuseClient,
): Promise<{ synced: number; failed: number; skipped: number }> => {
  if (people.length === 0) {
    return { synced: 0, failed: 0, skipped: 0 };
  }

  const { usesCompany, usesOpportunities } = getMappedFieldsByObject(mapping);

  const personIds: string[] = [];
  const companyIds: string[] = [];
  for (const person of people) {
    if (typeof person.id === 'string') personIds.push(person.id);
    if (typeof person.companyId === 'string' && person.companyId) {
      companyIds.push(person.companyId);
    }
  }

  const companiesById = usesCompany
    ? await reader.fetchCompaniesByIds(companyIds, mapping)
    : new Map<string, TwentyRecordMap>();

  const opportunities = usesOpportunities
    ? await reader.fetchOpportunitiesForPeople(personIds, companyIds)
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

  const payloads: NotifuseContactInput[] = [];
  let skipped = 0;

  for (const person of people) {
    const companyId = typeof person.companyId === 'string' ? person.companyId : '';
    const company = companyId ? companiesById.get(companyId) : undefined;
    const personId = typeof person.id === 'string' ? person.id : '';

    const personOpps = [
      ...(personId ? (oppByPerson.get(personId) ?? []) : []),
      ...(companyId ? (oppByCompany.get(companyId) ?? []) : []),
    ];

    const mapped = mapPersonToNotifuseContact(person, company, personOpps, mapping);
    if (!mapped) {
      skipped += 1;
      continue;
    }
    payloads.push(mapped);
  }

  if (payloads.length === 0) {
    return { synced: 0, failed: 0, skipped };
  }

  const summary = await client.importContacts(payloads);
  return {
    synced: summary.created + summary.updated,
    failed: summary.failed,
    skipped,
  };
};

const rethrowIfRetryable = (err: unknown): never => {
  if (err instanceof NotifuseApiError && err.isRetryable) {
    throw new RetryableLogicFunctionError(err.message);
  }
  const status =
    typeof err === 'object' && err !== null && 'status' in err
      ? Number((err as { status?: unknown }).status)
      : 0;
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    throw new RetryableLogicFunctionError(
      err instanceof Error ? err.message : `Transient HTTP ${status}`,
    );
  }
  throw err;
};

export interface GenericRecordEventItem {
  recordId?: string;
  properties?: {
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
    updatedFields?: string[] | null;
  };
}

export const handlePeopleUpsertEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
  opts: { filterByUpdatedFields?: boolean } = {},
) => {
  const runtime = loadSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const { personFields } = getMappedFieldsByObject(runtime.mapping);
  const recordIds: string[] = [];

  for (const evt of events) {
    const id =
      evt.recordId ??
      (typeof evt.properties?.after?.id === 'string'
        ? evt.properties.after.id
        : undefined);
    if (!id) continue;

    if (opts.filterByUpdatedFields) {
      const updated = evt.properties?.updatedFields;
      if (Array.isArray(updated) && updated.length > 0) {
        const touchesMapped = updated.some((field) => personFields.has(field));
        if (!touchesMapped) continue;
      }
    }

    recordIds.push(id);
  }

  if (recordIds.length === 0) {
    return { synced: 0, skipped: events.length };
  }

  try {
    const people = await deps.reader.fetchPeopleByIds(recordIds, runtime.mapping);
    return await syncPeopleRecords(
      people,
      runtime.mapping,
      deps.reader,
      runtime.client,
    );
  } catch (err) {
    return rethrowIfRetryable(err);
  }
};

export const handlePeopleDestroyedEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };
  if (!runtime.deleteEnabled) return { skipped: 'delete_disabled' };

  let deleted = 0;
  let skipped = 0;

  for (const evt of events) {
    const before = evt.properties?.before;
    const personId =
      evt.recordId ?? (typeof before?.id === 'string' ? before.id : '');
    const email = normalizeAndValidateEmail(
      (before?.emails as Record<string, unknown> | undefined)?.primaryEmail,
    );

    if (!personId || !email) {
      skipped += 1;
      continue;
    }

    try {
      const hasOther = await deps.reader.hasOtherActivePersonWithEmail(
        email,
        personId,
      );
      if (hasOther) {
        skipped += 1;
        continue;
      }

      // Provenance check: only delete contacts owned by this Twenty Person.
      const existing = await runtime.client.getContactByEmail(email);
      if (!existing || existing.external_id !== personId) {
        skipped += 1;
        continue;
      }

      const res = await runtime.client.deleteContact(email);
      if (res.deleted) deleted += 1;
      else skipped += 1;
    } catch (err) {
      rethrowIfRetryable(err);
    }
  }

  return { deleted, skipped };
};

export const handleCompanyUpdatedEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const { companyFields, usesCompany } = getMappedFieldsByObject(runtime.mapping);
  if (!usesCompany) return { skipped: 'company_unmapped' };

  const companyIds: string[] = [];
  for (const evt of events) {
    const id =
      evt.recordId ??
      (typeof evt.properties?.after?.id === 'string'
        ? evt.properties.after.id
        : undefined);
    if (!id) continue;

    const updated = evt.properties?.updatedFields;
    if (Array.isArray(updated) && updated.length > 0) {
      const touchesMapped = updated.some((field) => companyFields.has(field));
      if (!touchesMapped) continue;
    }
    companyIds.push(id);
  }

  const uniqueCompanyIds = Array.from(new Set(companyIds));
  if (uniqueCompanyIds.length === 0) {
    return { enqueued: 0 };
  }

  const now = (deps.now ?? Date.now)();
  const jobs: Array<{ payload: Record<string, unknown>; jobId: string }> = [];

  for (let i = 0; i < uniqueCompanyIds.length; i += COMPANY_BATCH_PER_JOB) {
    const batch = uniqueCompanyIds.slice(i, i + COMPANY_BATCH_PER_JOB);
    const runId = `co_${now}_${i}`;
    jobs.push({
      jobId: makeSafeJobId('sync', runId, 'p0'),
      payload: {
        mode: 'company',
        runId,
        mappingRevision: runtime.mapping.revision,
        pageIndex: 0,
        companyIds: batch,
      } satisfies SyncPagePayload,
    });
  }

  await deps.enqueueJobs({
    logicFunctionUniversalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
    jobs,
    retryLimit: 3,
    limiter: SYNC_WORKER_LIMITER,
  });

  return { enqueued: jobs.length };
};

export const handleOpportunityEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const { usesOpportunities } = getMappedFieldsByObject(runtime.mapping);
  if (!usesOpportunities) return { skipped: 'opportunities_disabled' };

  const personIds = new Set<string>();
  const companyIds = new Set<string>();

  for (const evt of events) {
    const before = evt.properties?.before;
    const after = evt.properties?.after;
    for (const side of [before, after]) {
      if (!side) continue;
      if (typeof side.pointOfContactId === 'string' && side.pointOfContactId) {
        personIds.add(side.pointOfContactId);
      }
      if (typeof side.companyId === 'string' && side.companyId) {
        companyIds.add(side.companyId);
      }
    }
  }

  let directSynced = 0;
  if (personIds.size > 0) {
    try {
      const people = await deps.reader.fetchPeopleByIds(
        Array.from(personIds),
        runtime.mapping,
      );
      const res = await syncPeopleRecords(
        people,
        runtime.mapping,
        deps.reader,
        runtime.client,
      );
      directSynced = res.synced;
    } catch (err) {
      rethrowIfRetryable(err);
    }
  }

  const companyList = Array.from(companyIds);
  if (companyList.length > 0) {
    const now = (deps.now ?? Date.now)();
    const jobs: Array<{ payload: Record<string, unknown>; jobId: string }> = [];
    for (let i = 0; i < companyList.length; i += COMPANY_BATCH_PER_JOB) {
      const batch = companyList.slice(i, i + COMPANY_BATCH_PER_JOB);
      const runId = `opp_${now}_${i}`;
      jobs.push({
        jobId: makeSafeJobId('sync', runId, 'p0'),
        payload: {
          mode: 'company',
          runId,
          mappingRevision: runtime.mapping.revision,
          pageIndex: 0,
          companyIds: batch,
        } satisfies SyncPagePayload,
      });
    }
    await deps.enqueueJobs({
      logicFunctionUniversalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
      jobs,
      retryLimit: 3,
      limiter: SYNC_WORKER_LIMITER,
    });
  }

  return { directSynced, enqueuedCompanies: companyList.length };
};

export const handleSyncPageWorker = async (
  payload: SyncPagePayload,
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadSyncRuntime(deps, {
    requireSyncEnabled: payload.mode !== 'full',
  });
  if (!runtime.ready) {
    return { skipped: runtime.reason };
  }

  if (runtime.mapping.revision !== payload.mappingRevision) {
    if (payload.mode !== 'company') {
      await finishSyncRun(deps.kv, {
        runId: payload.runId,
        lastError: 'Stopped because field mapping configuration changed',
        now: (deps.now ?? Date.now)(),
      });
    }
    return { skipped: 'mapping_revision_changed' };
  }

  if (payload.mode !== 'company') {
    const currentStatus = await readSyncStatus(deps.kv);
    if (currentStatus.runId && currentStatus.runId !== payload.runId) {
      return { skipped: 'superseded_run' };
    }
  }

  try {
    const page =
      payload.mode === 'company'
        ? await deps.reader.fetchPeopleByCompanyIds(
            payload.companyIds ?? [],
            runtime.mapping,
            { cursor: payload.cursor ?? null },
          )
        : await deps.reader.fetchPeoplePage(runtime.mapping, {
            cursor: payload.cursor ?? null,
            updatedAfter:
              payload.mode === 'incremental' ? payload.updatedAfter ?? null : null,
          });

    const res = await syncPeopleRecords(
      page.records,
      runtime.mapping,
      deps.reader,
      runtime.client,
    );

    if (payload.mode !== 'company') {
      await updateSyncHeartbeat(deps.kv, {
        runId: payload.runId,
        syncedDelta: res.synced,
        errorDelta: res.failed,
        now: (deps.now ?? Date.now)(),
      });
    }

    if (page.hasNextPage && page.endCursor) {
      const nextPageIndex = payload.pageIndex + 1;
      await deps.enqueueJobs({
        logicFunctionUniversalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
        jobs: [
          {
            jobId: makeSafeJobId('sync', payload.runId, `p${nextPageIndex}`),
            payload: {
              ...payload,
              pageIndex: nextPageIndex,
              cursor: page.endCursor,
            },
          },
        ],
        retryLimit: 3,
        limiter: SYNC_WORKER_LIMITER,
      });
    } else if (payload.mode !== 'company') {
      // Only mark the run complete on the final page (never in a per-page finally).
      await finishSyncRun(deps.kv, {
        runId: payload.runId,
        lastError: null,
        advanceNightlyCursorTo:
          payload.mode === 'incremental'
            ? payload.advanceNightlyCursorTo ?? null
            : null,
        now: (deps.now ?? Date.now)(),
      });
    }

    return {
      synced: res.synced,
      failed: res.failed,
      hasNextPage: page.hasNextPage,
    };
  } catch (err) {
    if (
      err instanceof NotifuseApiError &&
      err.isRetryable
    ) {
      throw new RetryableLogicFunctionError(err.message);
    }
    if (payload.mode !== 'company') {
      await finishSyncRun(deps.kv, {
        runId: payload.runId,
        lastError: err instanceof Error ? err.message : 'Sync worker failed',
        now: (deps.now ?? Date.now)(),
      });
    }
    throw err;
  }
};

export const handleNightlyIncrementalCron = async (deps: SyncRuntimeDeps) => {
  const runtime = loadSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const nowMs = (deps.now ?? Date.now)();
  const currentStatus = await readSyncStatus(deps.kv);
  const updatedAfter =
    currentStatus.lastNightlySyncAt ??
    new Date(nowMs - NIGHTLY_DEFAULT_WINDOW_MS).toISOString();
  const nextCursorTarget = new Date(nowMs - NIGHTLY_OVERLAP_MS).toISOString();
  const runId = `nightly_${nowMs}`;

  const acquired = await startSyncRun(deps.kv, {
    runId,
    mode: 'incremental',
    mappingRevision: runtime.mapping.revision,
    now: nowMs,
  });
  if (!acquired.started) {
    return { skipped: 'sync_already_in_progress', runId: acquired.status.runId };
  }

  // Enqueue first incremental People page.
  await deps.enqueueJobs({
    logicFunctionUniversalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
    jobs: [
      {
        jobId: makeSafeJobId('sync', runId, 'p0'),
        payload: {
          mode: 'incremental',
          runId,
          mappingRevision: runtime.mapping.revision,
          pageIndex: 0,
          updatedAfter,
          advanceNightlyCursorTo: nextCursorTarget,
        } satisfies SyncPagePayload,
      },
    ],
    retryLimit: 3,
    limiter: SYNC_WORKER_LIMITER,
  });

  // Also queue people linked to recently modified Companies or Opportunities.
  const { usesCompany, usesOpportunities } = getMappedFieldsByObject(runtime.mapping);
  const affectedCompanyIds = new Set<string>();
  const affectedPersonIds = new Set<string>();

  if (usesCompany) {
    let cursor: string | null = null;
    for (let p = 0; p < 10; p += 1) {
      const page = await deps.reader.fetchUpdatedCompanyIds(updatedAfter, cursor);
      for (const id of page.records) affectedCompanyIds.add(id);
      if (!page.hasNextPage || !page.endCursor) break;
      cursor = page.endCursor;
    }
  }

  if (usesOpportunities) {
    let cursor: string | null = null;
    for (let p = 0; p < 10; p += 1) {
      const page = await deps.reader.fetchUpdatedOpportunityRefs(updatedAfter, cursor);
      for (const ref of page.records) {
        if (ref.pointOfContactId) affectedPersonIds.add(ref.pointOfContactId);
        if (ref.companyId) affectedCompanyIds.add(ref.companyId);
      }
      if (!page.hasNextPage || !page.endCursor) break;
      cursor = page.endCursor;
    }
  }

  if (affectedPersonIds.size > 0) {
    const people = await deps.reader.fetchPeopleByIds(
      Array.from(affectedPersonIds),
      runtime.mapping,
    );
    await syncPeopleRecords(people, runtime.mapping, deps.reader, runtime.client);
  }

  const companyArray = Array.from(affectedCompanyIds);
  if (companyArray.length > 0) {
    const jobs: Array<{ payload: Record<string, unknown>; jobId: string }> = [];
    for (let i = 0; i < companyArray.length; i += COMPANY_BATCH_PER_JOB) {
      const batch = companyArray.slice(i, i + COMPANY_BATCH_PER_JOB);
      const coRunId = `nightly_co_${nowMs}_${i}`;
      jobs.push({
        jobId: makeSafeJobId('sync', coRunId, 'p0'),
        payload: {
          mode: 'company',
          runId: coRunId,
          mappingRevision: runtime.mapping.revision,
          pageIndex: 0,
          companyIds: batch,
        } satisfies SyncPagePayload,
      });
    }
    await deps.enqueueJobs({
      logicFunctionUniversalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
      jobs,
      retryLimit: 3,
      limiter: SYNC_WORKER_LIMITER,
    });
  }

  return {
    started: true,
    runId,
    updatedAfter,
    enqueuedCompanies: companyArray.length,
  };
};
