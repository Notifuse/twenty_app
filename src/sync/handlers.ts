import { RetryableLogicFunctionError } from 'twenty-sdk/logic-function';

import {
  SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';
import { NotifuseApiError, NotifuseClient } from 'src/notifuse/client';
import { describeTarget, readBooleanVar, readNotifuseConfig } from 'src/notifuse/config';
import { COMPANY_SYNC_FIELDS } from 'src/sync/company-mapper';
import {
  checkCompanySupport,
  COMPANIES_FAILED_REF,
  companiesFailedIssue,
  syncCompanyRecords,
} from 'src/sync/company-sync';
import {
  normalizeAndValidateEmail,
  type TwentyRecordMap,
} from 'src/sync/contact-mapper';
import {
  getMappedFieldsByObject,
  parseFieldMappingJson,
  type FieldMappingConfig,
} from 'src/sync/mapping-schema';
import {
  buildPersonContacts,
  importPersonContacts,
} from 'src/sync/people-import';
import { recordSyncOutcome } from 'src/sync/sync-issues';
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
  /** `left_company` removes the links to the companies that People have left. */
  mode: 'full' | 'incremental' | 'company' | 'left_company';
  /** The Notifuse workspace the run was started for: it stops if the settings change. */
  target?: string;
  /** For `left_company`: the companies each Person moved between, the current one included. */
  leftCompanies?: Record<string, string[]>;
  /** Companies go first, so that contacts find them. Absent means people. */
  phase?: 'companies' | 'people';
  runId: string;
  mappingRevision: number;
  pageIndex: number;
  cursor?: string | null;
  updatedAfter?: string | null;
  advanceNightlyCursorTo?: string | null;
  companyIds?: string[];
}

export const SYNC_WORKER_LIMITER = { max: 6, durationMs: 60_000 };
/** Jobs with the same limits share one schedule: these must not delay the pages of a sync. */
const LEFT_COMPANY_LIMITER = { max: 60, durationMs: 60_000 };
const COMPANY_BATCH_PER_JOB = 25;
const NIGHTLY_DEFAULT_WINDOW_MS = 25 * 60 * 60 * 1000;
const NIGHTLY_OVERLAP_MS = 5 * 60 * 1000;

export interface ReadySyncRuntime {
  ready: true;
  client: NotifuseClient;
  mapping: FieldMappingConfig;
  deleteEnabled: boolean;
  companySync: boolean;
  target: string;
}

export const loadSyncRuntime = (
  deps: SyncRuntimeDeps,
  opts: { requireSyncEnabled?: boolean } = {},
): { ready: false; reason: string } | ReadySyncRuntime => {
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
    companySync: readBooleanVar(deps.env.COMPANY_SYNC_ENABLED),
    target: describeTarget(configResult.config),
  };
};

const importPeople = async (
  people: TwentyRecordMap[],
  runtime: ReadySyncRuntime,
  deps: SyncRuntimeDeps,
) => {
  const { entries, skipped } = await buildPersonContacts(
    people,
    runtime.mapping,
    deps.reader,
  );
  const summary = await importPersonContacts(entries, {
    client: runtime.client,
    reader: deps.reader,
    mapping: runtime.mapping,
    companySync: runtime.companySync,
    kv: deps.kv,
    now: deps.now?.(),
  });

  return {
    counts: {
      synced: summary.created + summary.updated,
      failed: summary.failed,
      skipped,
    },
    companiesFailed: summary.companiesFailed,
    linkedContactIds: summary.linkedContactIds,
    duplicatePersonIds: summary.duplicatePersonIds,
  };
};

export const syncPeopleRecords = async (
  people: TwentyRecordMap[],
  runtime: ReadySyncRuntime,
  deps: SyncRuntimeDeps,
): Promise<{ synced: number; failed: number; skipped: number }> =>
  (await importPeople(people, runtime, deps)).counts;

const syncCompanies = async (
  companies: TwentyRecordMap[],
  runtime: ReadySyncRuntime,
  deps: SyncRuntimeDeps,
): Promise<{ supported: boolean; synced: number; failed: number }> => {
  const support = await checkCompanySupport(runtime.client);
  if (!support.supported) {
    await recordSyncOutcome(deps.kv, { ...support, now: deps.now?.() });
    return { supported: false, synced: 0, failed: 0 };
  }
  const result = await syncCompanyRecords(companies, runtime.client);
  await recordSyncOutcome(deps.kv, {
    issues: result.issues,
    resolved: [
      ...support.resolved,
      COMPANIES_FAILED_REF,
      ...result.resolved,
    ],
    now: deps.now?.(),
  });
  return { supported: true, synced: result.accepted.size, failed: result.failed };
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

const readEventRecordId = (evt: GenericRecordEventItem): string | undefined =>
  evt.recordId ??
  (typeof evt.properties?.after?.id === 'string' ? evt.properties.after.id : undefined);

/** An event that does not say which fields changed counts as touching all of them. */
const touchesAnyField = (
  evt: GenericRecordEventItem,
  fields: ReadonlySet<string>,
): boolean => {
  const updated = evt.properties?.updatedFields;
  if (!Array.isArray(updated) || updated.length === 0) return true;
  return updated.some((field) => fields.has(field));
};

/** Only the event knows the previous company: a job of its own retries until it is unlinked. */
const enqueueLeftCompanies = async (
  leftCompanies: Record<string, string[]>,
  runtime: ReadySyncRuntime,
  deps: SyncRuntimeDeps,
): Promise<void> => {
  await deps.enqueueJobs({
    logicFunctionUniversalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
    jobs: [
      {
        payload: {
          mode: 'left_company',
          target: runtime.target,
          runId: `left_${(deps.now ?? Date.now)()}`,
          mappingRevision: runtime.mapping.revision,
          pageIndex: 0,
          leftCompanies,
        } satisfies SyncPagePayload,
      },
    ],
    retryLimit: 3,
    limiter: LEFT_COMPANY_LIMITER,
  });
};

const MAX_COMPANY_MOVES = 3;

/**
 * Removes the links to the companies that People have left. Links added in Notifuse to other
 * companies are never touched. A Person can move again while this runs, or an older import
 * can end late, so each round imports the People again, removes the links, then reads Twenty
 * once more, until it still has the company that was imported.
 */
const unlinkLeftCompanies = async (
  leftCompanies: Record<string, string[]>,
  runtime: ReadySyncRuntime,
  deps: SyncRuntimeDeps,
): Promise<{ unlinked: number }> => {
  const left = new Map(
    Object.entries(leftCompanies).map(([personId, ids]) => [personId, new Set(ids)]),
  );
  const current = new Map<string, string>();
  let unlinked = 0;

  for (let round = 0; round < MAX_COMPANY_MOVES; round += 1) {
    const people = await deps.reader.fetchPeopleByIds(Array.from(left.keys()), runtime.mapping);
    const moved = people.filter(
      (person) => current.get(String(person.id)) !== asId(person.companyId),
    );
    if (moved.length === 0) break;

    const { companiesFailed, linkedContactIds } = await importPeople(moved, runtime, deps);
    if (companiesFailed) {
      throw new RetryableLogicFunctionError('The company routes of Notifuse failed');
    }

    const contactsByCompany = new Map<string, string[]>();
    for (const person of moved) {
      const personId = String(person.id);
      const companyId = asId(person.companyId);
      current.set(personId, companyId);
      const companies = left.get(personId)!.add(companyId);
      // A refused contact is left alone: its email can be the one of another contact.
      const contactId = linkedContactIds.get(personId);
      if (!contactId) continue;
      for (const id of companies) {
        if (!id || id === companyId) continue;
        contactsByCompany.set(id, [...(contactsByCompany.get(id) ?? []), contactId]);
        unlinked += 1;
      }
    }
    for (const [companyId, contactIds] of contactsByCompany) {
      await runtime.client.unlinkCompanyContacts(companyId, contactIds);
    }
  }
  return { unlinked };
};

const asId = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Person fields a company link is made of. */
const COMPANY_LINK_FIELDS = ['company', 'companyId', 'jobTitle'];

export const handlePeopleUpsertEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
  opts: { filterByUpdatedFields?: boolean } = {},
) => {
  const runtime = loadSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const { personFields } = getMappedFieldsByObject(runtime.mapping);
  const watchedFields = new Set([
    ...personFields,
    ...(runtime.companySync ? COMPANY_LINK_FIELDS : []),
  ]);
  const recordIds: string[] = [];
  const leftCompanies: Record<string, string[]> = {};

  for (const evt of events) {
    const id = readEventRecordId(evt);
    if (!id) continue;
    if (opts.filterByUpdatedFields && !touchesAnyField(evt, watchedFields)) continue;

    recordIds.push(id);

    const { before, after } = evt.properties ?? {};
    const from = asId(before?.companyId);
    const to = asId(after?.companyId);
    if (runtime.companySync && before && after && from !== to) {
      // The new company too: an import that ends late can link it after the Person left it.
      leftCompanies[id] = [...(leftCompanies[id] ?? []), from, to].filter(Boolean);
    }
  }

  if (recordIds.length === 0) {
    return { synced: 0, skipped: events.length };
  }

  try {
    const people = await deps.reader.fetchPeopleByIds(recordIds, runtime.mapping);
    const { counts, duplicatePersonIds } = await importPeople(people, runtime, deps);
    // The contact is the one of another Person: the job would import this one over it.
    for (const id of duplicatePersonIds) delete leftCompanies[id];
    return counts;
  } catch (err) {
    return rethrowIfRetryable(err);
  } finally {
    // Even after an import that failed: no other run knows which company was left.
    if (Object.keys(leftCompanies).length > 0) {
      await enqueueLeftCompanies(leftCompanies, runtime, deps);
    }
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

const syncCompanyIds = async (
  ids: string[],
  runtime: ReadySyncRuntime,
  deps: SyncRuntimeDeps,
) => {
  try {
    const companies = await deps.reader.fetchCompaniesByIds(ids, runtime.mapping, {
      always: true,
    });
    return await syncCompanies(Array.from(companies.values()), runtime, deps);
  } catch (err) {
    return rethrowIfRetryable(err);
  }
};

export const handleCompanyCreatedEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };
  if (!runtime.companySync) return { skipped: 'company_sync_disabled' };

  const ids = events.map(readEventRecordId).filter((id): id is string => Boolean(id));
  if (ids.length === 0) return { synced: 0, failed: 0 };

  const { synced, failed } = await syncCompanyIds(ids, runtime, deps);
  return { synced, failed };
};

export const handleCompanyUpdatedEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const { companyFields, usesCompany } = getMappedFieldsByObject(runtime.mapping);
  if (!usesCompany && !runtime.companySync) return { skipped: 'company_unmapped' };

  const idsTouching = (fields: ReadonlySet<string>): string[] =>
    Array.from(
      new Set(
        events
          .filter((evt) => touchesAnyField(evt, fields))
          .map(readEventRecordId)
          .filter((id): id is string => Boolean(id)),
      ),
    );

  // The contacts first: they do not depend on the company calls.
  const uniqueCompanyIds = usesCompany ? idsTouching(companyFields) : [];
  const enqueued = await enqueuePeopleOfCompanies(uniqueCompanyIds, runtime, deps);

  const syncedIds = runtime.companySync ? idsTouching(COMPANY_SYNC_FIELDS) : [];
  if (syncedIds.length > 0) await syncCompanyIds(syncedIds, runtime, deps);

  return { enqueued };
};

const enqueuePeopleOfCompanies = async (
  uniqueCompanyIds: string[],
  runtime: ReadySyncRuntime,
  deps: SyncRuntimeDeps,
): Promise<number> => {
  if (uniqueCompanyIds.length === 0) return 0;

  const now = (deps.now ?? Date.now)();
  const jobs: Array<{ payload: Record<string, unknown>; jobId: string }> = [];

  for (let i = 0; i < uniqueCompanyIds.length; i += COMPANY_BATCH_PER_JOB) {
    const batch = uniqueCompanyIds.slice(i, i + COMPANY_BATCH_PER_JOB);
    const runId = `co_${now}_${i}`;
    jobs.push({
      jobId: makeSafeJobId('sync', runId, 'p0'),
      payload: {
        mode: 'company',
        target: runtime.target,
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

  return jobs.length;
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
      const res = await syncPeopleRecords(people, runtime, deps);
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
          target: runtime.target,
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

/** The first job of a run that reads every Person: the companies first when they are synced. */
export const buildFirstPageJob = (
  payload: Omit<SyncPagePayload, 'phase' | 'pageIndex' | 'cursor'>,
  companySync: boolean,
): { jobId: string; payload: Record<string, unknown> } => ({
  jobId: makeSafeJobId('sync', payload.runId, companySync ? 'c0' : 'p0'),
  payload: {
    ...payload,
    ...(companySync ? { phase: 'companies' as const } : {}),
    pageIndex: 0,
  } satisfies SyncPagePayload,
});

/** The next nightly run starts from the same time as this one. */
const keepPeriodOpen = (payload: SyncPagePayload): Partial<SyncPagePayload> => ({
  advanceNightlyCursorTo: payload.updatedAfter ?? null,
});

/** Syncs one page of companies, then queues the next one, or the first page of people. */
const runCompaniesPage = async (
  payload: SyncPagePayload,
  runtime: ReadySyncRuntime,
  deps: SyncRuntimeDeps,
) => {
  let synced = 0;
  let failed = 0;
  let nextCursor: string | null = null;
  let completed = true;

  if (runtime.companySync) {
    const page = await deps.reader.fetchCompaniesPage({
      cursor: payload.cursor ?? null,
      updatedAfter: payload.mode === 'incremental' ? (payload.updatedAfter ?? null) : null,
    });
    try {
      const res = await syncCompanies(page.records, runtime, deps);
      synced = res.synced;
      failed = res.failed;
      if (res.supported && page.hasNextPage) nextCursor = page.endCursor;
    } catch (err) {
      if (!(err instanceof NotifuseApiError) || err.isRetryable) throw err;
      // The contacts do not wait for the companies. The next nightly run covers this period
      // again, companies included.
      completed = false;
      await recordSyncOutcome(deps.kv, {
        issues: [companiesFailedIssue(err)],
        resolved: [],
        now: deps.now?.(),
      });
    }
    await updateSyncHeartbeat(deps.kv, {
      runId: payload.runId,
      companySyncedDelta: synced,
      companyErrorDelta: failed,
      now: (deps.now ?? Date.now)(),
    });
  }

  const pageIndex = nextCursor ? payload.pageIndex + 1 : 0;
  await deps.enqueueJobs({
    logicFunctionUniversalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
    jobs: [
      {
        jobId: makeSafeJobId('sync', payload.runId, `${nextCursor ? 'c' : 'p'}${pageIndex}`),
        payload: {
          ...payload,
          phase: nextCursor ? 'companies' : 'people',
          pageIndex,
          cursor: nextCursor,
          ...(completed ? {} : keepPeriodOpen(payload)),
        } satisfies SyncPagePayload,
      },
    ],
    retryLimit: 3,
    limiter: SYNC_WORKER_LIMITER,
  });

  return { synced, failed, hasNextPage: Boolean(nextCursor) };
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

  const tracksRun = payload.mode === 'full' || payload.mode === 'incremental';

  // A run never goes on in another workspace than the one it was started for.
  if (payload.target !== undefined && payload.target !== runtime.target) {
    if (tracksRun) {
      await finishSyncRun(deps.kv, {
        runId: payload.runId,
        lastError: 'Stopped because the Notifuse workspace changed',
        now: (deps.now ?? Date.now)(),
      });
    }
    return { skipped: 'target_changed' };
  }

  if (payload.mode === 'left_company') {
    if (!runtime.companySync) return { skipped: 'company_sync_disabled' };
    try {
      return await unlinkLeftCompanies(payload.leftCompanies ?? {}, runtime, deps);
    } catch (err) {
      // No later run would remove these links: any failure is worth a retry.
      throw new RetryableLogicFunctionError(err instanceof Error ? err.message : String(err));
    }
  }

  if (runtime.mapping.revision !== payload.mappingRevision) {
    if (tracksRun) {
      await finishSyncRun(deps.kv, {
        runId: payload.runId,
        lastError: 'Stopped because field mapping configuration changed',
        now: (deps.now ?? Date.now)(),
      });
    }
    return { skipped: 'mapping_revision_changed' };
  }

  if (tracksRun) {
    const currentStatus = await readSyncStatus(deps.kv);
    if (currentStatus.runId && currentStatus.runId !== payload.runId) {
      return { skipped: 'superseded_run' };
    }
  }

  try {
    if (payload.phase === 'companies') {
      return await runCompaniesPage(payload, runtime, deps);
    }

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

    const { counts: res, companiesFailed } = await importPeople(page.records, runtime, deps);
    const next = companiesFailed ? { ...payload, ...keepPeriodOpen(payload) } : payload;

    if (tracksRun) {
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
              ...next,
              pageIndex: nextPageIndex,
              cursor: page.endCursor,
            },
          },
        ],
        retryLimit: 3,
        limiter: SYNC_WORKER_LIMITER,
      });
    } else if (tracksRun) {
      // Only mark the run complete on the final page (never in a per-page finally).
      await finishSyncRun(deps.kv, {
        runId: payload.runId,
        lastError: null,
        advanceNightlyCursorTo:
          payload.mode === 'incremental'
            ? next.advanceNightlyCursorTo ?? null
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
    if (tracksRun) {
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
    nightlyStart: updatedAfter,
    now: nowMs,
  });
  if (!acquired.started) {
    return { skipped: 'sync_already_in_progress', runId: acquired.status.runId };
  }

  // Enqueue the first incremental page.
  await deps.enqueueJobs({
    logicFunctionUniversalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
    jobs: [
      buildFirstPageJob(
        {
          mode: 'incremental',
          target: runtime.target,
          runId,
          mappingRevision: runtime.mapping.revision,
          updatedAfter,
          advanceNightlyCursorTo: nextCursorTarget,
        },
        runtime.companySync,
      ),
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
    await syncPeopleRecords(people, runtime, deps);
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
          target: runtime.target,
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
