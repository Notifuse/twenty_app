import { RetryableLogicFunctionError } from 'twenty-sdk/logic-function';

import {
  SYNC_MAPPED_LISTS_WORKER_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';
import { NotifuseApiError, NotifuseClient } from 'src/notifuse/client';
import { readNotifuseConfig } from 'src/notifuse/config';
import { type NotifuseContactInput, type NotifuseList } from 'src/notifuse/types';
import {
  mapPersonToNotifuseContact,
  normalizeAndValidateEmail,
  type TwentyOpportunityRecord,
  type TwentyRecordMap,
} from 'src/sync/contact-mapper';
import {
  SYNC_WORKER_LIMITER,
  type GenericRecordEventItem,
  type SyncRuntimeDeps,
} from 'src/sync/handlers';
import {
  getEnabledListRulesForWorkspace,
  parseListMappingJson,
  type ListMappingConfig,
  type ListMappingRule,
} from 'src/sync/list-mapping-schema';
import {
  finishListSyncRun,
  readListSyncStatus,
  releaseListSyncLock,
  startListSyncRun,
  updateListSyncHeartbeat,
  type ListSyncRunMode,
} from 'src/sync/list-sync-lock';
import {
  getMappedFieldsByObject,
  parseFieldMappingJson,
  type FieldMappingConfig,
} from 'src/sync/mapping-schema';
import { makeSafeJobId } from 'src/sync/sync-lock';
import { type TwentySyncReader } from 'src/sync/twenty-reader';

export const LIST_REMOVE_DIRECT_THRESHOLD = 25;
const LIST_REMOVE_CONCURRENCY = 5;
const LIST_NIGHTLY_DEFAULT_WINDOW_MS = 25 * 60 * 60 * 1000;
const LIST_NIGHTLY_OVERLAP_MS = 5 * 60 * 1000;

export interface SyncMappedListsWorkerPayload {
  mode: ListSyncRunMode | 'remove_batch';
  runId: string;
  mappingRevision: number;
  workspaceId: string;
  ruleIndex: number;
  pageIndex: number;
  cursor?: string | null;
  updatedAfter?: string | null;
  advanceCursorTo?: string | null;
  notifuseListId?: string;
  emails?: string[];
  twentyListIds?: string[];
}

export type ListSyncRuntime =
  | { ready: false; reason: string }
  | {
      ready: true;
      client: NotifuseClient;
      fieldMapping: FieldMappingConfig;
      listMapping: ListMappingConfig;
      enabledRules: ListMappingRule[];
      workspaceId: string;
    };

export const loadListSyncRuntime = (deps: SyncRuntimeDeps): ListSyncRuntime => {
  const configResult = readNotifuseConfig(deps.env);
  if (!configResult.configured) {
    return { ready: false, reason: 'not_configured' };
  }

  const listMappingResult = parseListMappingJson(deps.env.LIST_MAPPING_JSON);
  if (!listMappingResult.ok) {
    throw new Error(`Invalid LIST_MAPPING_JSON: ${listMappingResult.error}`);
  }

  const enabledRules = getEnabledListRulesForWorkspace(
    listMappingResult.config,
    configResult.config.workspaceId,
  );
  if (enabledRules.length === 0) {
    return { ready: false, reason: 'no_list_mappings' };
  }

  const fieldMappingResult = parseFieldMappingJson(deps.env.FIELD_MAPPING_JSON);
  if (!fieldMappingResult.ok) {
    throw new Error(`Invalid FIELD_MAPPING_JSON: ${fieldMappingResult.error}`);
  }

  const client = deps.createNotifuseClient
    ? deps.createNotifuseClient(configResult.config)
    : new NotifuseClient(configResult.config);

  return {
    ready: true,
    client,
    fieldMapping: fieldMappingResult.config,
    listMapping: listMappingResult.config,
    enabledRules,
    workspaceId: configResult.config.workspaceId,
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

const runWithConcurrency = async <T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> => {
  if (items.length === 0) return [];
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

const validateNotifuseTargetList = async (
  client: NotifuseClient,
  rule: ListMappingRule,
  listCache: Map<string, NotifuseList | null>,
): Promise<{ allowed: true; list: NotifuseList } | { allowed: false; reason: string }> => {
  let targetList = listCache.get(rule.notifuseListId);
  if (targetList === undefined) {
    try {
      targetList = await client.getList(rule.notifuseListId);
      listCache.set(rule.notifuseListId, targetList);
    } catch (err) {
      if (err instanceof NotifuseApiError && err.status === 404) {
        listCache.set(rule.notifuseListId, null);
        return { allowed: false, reason: 'list_not_found' };
      }
      throw err;
    }
  }

  if (!targetList) {
    return { allowed: false, reason: 'list_not_found' };
  }

  if (targetList.is_double_optin && !rule.skipDoubleOptIn) {
    return { allowed: false, reason: 'double_optin_blocked' };
  }

  return { allowed: true, list: targetList };
};

export const hydrateContactsForPeople = async (
  people: TwentyRecordMap[],
  mapping: FieldMappingConfig,
  reader: TwentySyncReader,
): Promise<{
  payloadsByPersonId: Map<string, NotifuseContactInput>;
  skipped: number;
}> => {
  const payloadsByPersonId = new Map<string, NotifuseContactInput>();
  if (people.length === 0) {
    return { payloadsByPersonId, skipped: 0 };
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
    if (!mapped || !personId) {
      skipped += 1;
      continue;
    }
    payloadsByPersonId.set(personId, mapped);
  }

  return { payloadsByPersonId, skipped };
};

export const importAndSampleVerifyForList = async (
  payloads: NotifuseContactInput[],
  notifuseListId: string,
  client: NotifuseClient,
): Promise<{ synced: number; failed: number; unverified: number }> => {
  if (payloads.length === 0) {
    return { synced: 0, failed: 0, unverified: 0 };
  }

  const summary = await client.importContacts(payloads, [notifuseListId]);
  const succeededEmails = summary.operations
    .filter((op) => op.action === 'create' || op.action === 'update')
    .map((op) => op.email);

  let unverified = 0;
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
        sample.map((email) => client.getContactListByIds(email, notifuseListId)),
      );
      if (checks.some((row) => row === null)) {
        unverified = 1;
      }
    } catch {
      unverified = 1;
    }
  }

  return {
    synced: summary.created + summary.updated,
    failed: summary.failed,
    unverified,
  };
};

export const safeRemoveEmailsFromTargetList = async (params: {
  emails: string[];
  notifuseListId: string;
  enabledTwentyListIdsForTarget: string[];
  reader: TwentySyncReader;
  client: NotifuseClient;
}): Promise<{
  removed: number;
  skippedStillActive: number;
  skippedOptOut: number;
  skippedNotFound: number;
  failed: number;
}> => {
  const uniqueEmails = Array.from(
    new Set(
      params.emails
        .map((email) => normalizeAndValidateEmail(email))
        .filter((email): email is string => email !== null),
    ),
  );

  let removed = 0;
  let skippedStillActive = 0;
  let skippedOptOut = 0;
  let skippedNotFound = 0;
  let failed = 0;

  await runWithConcurrency(uniqueEmails, LIST_REMOVE_CONCURRENCY, async (email) => {
    try {
      if (params.reader.hasActiveMemberForEmailInLists) {
        const stillActive = await params.reader.hasActiveMemberForEmailInLists(
          email,
          params.enabledTwentyListIdsForTarget,
        );
        if (stillActive) {
          skippedStillActive += 1;
          return;
        }
      }

      const membership = await params.client.getContactListByIds(
        email,
        params.notifuseListId,
      );
      if (!membership) {
        skippedNotFound += 1;
        return;
      }

      // Preserve legal opt-out records (unsubscribed, bounced, complained).
      if (membership.status !== 'active' && membership.status !== 'pending') {
        skippedOptOut += 1;
        return;
      }

      const res = await params.client.removeContactFromList(
        email,
        params.notifuseListId,
      );
      if (res.status === 'removed') {
        removed += 1;
      } else {
        skippedNotFound += 1;
      }
    } catch (err) {
      if (err instanceof NotifuseApiError && err.isRetryable) {
        throw err;
      }
      failed += 1;
    }
  });

  return { removed, skippedStillActive, skippedOptOut, skippedNotFound, failed };
};

const getEnabledTwentyListIdsByTarget = (
  enabledRules: ListMappingRule[],
): Map<string, string[]> => {
  const map = new Map<string, Set<string>>();
  for (const rule of enabledRules) {
    const set = map.get(rule.notifuseListId) ?? new Set<string>();
    set.add(rule.twentyListId);
    map.set(rule.notifuseListId, set);
  }
  const out = new Map<string, string[]>();
  for (const [targetId, set] of map.entries()) {
    out.set(targetId, Array.from(set));
  }
  return out;
};

const enqueueRemoveBatches = async (params: {
  removalsByTarget: Map<string, Set<string>>;
  enabledTwentyListIdsByTarget: Map<string, string[]>;
  mappingRevision: number;
  workspaceId: string;
  deps: SyncRuntimeDeps;
}): Promise<number> => {
  const now = (params.deps.now ?? Date.now)();
  const jobs: Array<{ payload: Record<string, unknown>; jobId: string }> = [];
  let idx = 0;

  for (const [notifuseListId, emailSet] of params.removalsByTarget.entries()) {
    const emails = Array.from(emailSet);
    const twentyListIds =
      params.enabledTwentyListIdsByTarget.get(notifuseListId) ?? [];
    for (let i = 0; i < emails.length; i += LIST_REMOVE_DIRECT_THRESHOLD) {
      const chunk = emails.slice(i, i + LIST_REMOVE_DIRECT_THRESHOLD);
      const runId = `lmrm_${now}_${idx}`;
      jobs.push({
        jobId: makeSafeJobId('lrm', runId, `p${i}`),
        payload: {
          mode: 'remove_batch',
          runId,
          mappingRevision: params.mappingRevision,
          workspaceId: params.workspaceId,
          ruleIndex: 0,
          pageIndex: 0,
          notifuseListId,
          emails: chunk,
          twentyListIds,
        } satisfies SyncMappedListsWorkerPayload,
      });
      idx += 1;
    }
  }

  if (jobs.length === 0) return 0;

  await params.deps.enqueueJobs({
    logicFunctionUniversalIdentifier: SYNC_MAPPED_LISTS_WORKER_UNIVERSAL_IDENTIFIER,
    jobs,
    retryLimit: 3,
    limiter: SYNC_WORKER_LIMITER,
  });

  return jobs.length;
};

export const handleListMemberAddedEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadListSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const rulesByTwentyList = new Map<string, ListMappingRule[]>();
  for (const rule of runtime.enabledRules) {
    const arr = rulesByTwentyList.get(rule.twentyListId) ?? [];
    arr.push(rule);
    rulesByTwentyList.set(rule.twentyListId, arr);
  }

  const candidatePairs: Array<{ personId: string; listId: string }> = [];
  for (const evt of events) {
    const side = evt.properties?.after;
    const personId = typeof side?.personId === 'string' ? side.personId : '';
    const listId = typeof side?.listId === 'string' ? side.listId : '';
    if (!personId || !listId) continue;
    if (!rulesByTwentyList.has(listId)) continue;
    candidatePairs.push({ personId, listId });
  }

  if (candidatePairs.length === 0) {
    return { synced: 0, skipped: events.length, blocked: 0, unverified: 0 };
  }

  try {
    const uniquePersonIds = Array.from(new Set(candidatePairs.map((p) => p.personId)));
    const uniqueTwentyListIds = Array.from(new Set(candidatePairs.map((p) => p.listId)));

    // Re-verify live Twenty membership to converge safely under out-of-order toggle events.
    const liveMembershipByPerson = deps.reader.listMappedListIdsForPeople
      ? await deps.reader.listMappedListIdsForPeople(
          uniquePersonIds,
          uniqueTwentyListIds,
        )
      : null;

    const listCache = new Map<string, NotifuseList | null>();
    const personIdsByNotifuseList = new Map<string, Set<string>>();
    const allNeededPersonIds = new Set<string>();
    let blocked = 0;

    for (const pair of candidatePairs) {
      if (liveMembershipByPerson) {
        const liveLists = liveMembershipByPerson.get(pair.personId) ?? [];
        if (!liveLists.includes(pair.listId)) {
          continue;
        }
      }

      const matchingRules = rulesByTwentyList.get(pair.listId) ?? [];
      for (const rule of matchingRules) {
        const validation = await validateNotifuseTargetList(
          runtime.client,
          rule,
          listCache,
        );
        if (!validation.allowed) {
          blocked += 1;
          continue;
        }
        const set = personIdsByNotifuseList.get(rule.notifuseListId) ?? new Set<string>();
        set.add(pair.personId);
        personIdsByNotifuseList.set(rule.notifuseListId, set);
        allNeededPersonIds.add(pair.personId);
      }
    }

    if (allNeededPersonIds.size === 0) {
      return { synced: 0, skipped: candidatePairs.length, blocked, unverified: 0 };
    }

    const activePeople = await deps.reader.fetchPeopleByIds(
      Array.from(allNeededPersonIds),
      runtime.fieldMapping,
    );
    const { payloadsByPersonId, skipped } = await hydrateContactsForPeople(
      activePeople,
      runtime.fieldMapping,
      deps.reader,
    );

    let synced = 0;
    let failed = 0;
    let unverified = 0;

    for (const [notifuseListId, pidSet] of personIdsByNotifuseList.entries()) {
      const payloads: NotifuseContactInput[] = [];
      for (const pid of pidSet) {
        const contact = payloadsByPersonId.get(pid);
        if (contact) payloads.push(contact);
      }
      const res = await importAndSampleVerifyForList(
        payloads,
        notifuseListId,
        runtime.client,
      );
      synced += res.synced;
      failed += res.failed;
      unverified += res.unverified;
    }

    return { synced, failed, skipped, blocked, unverified };
  } catch (err) {
    return rethrowIfRetryable(err);
  }
};

export const handleListMemberRemovedEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadListSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const removeRulesByTwentyList = new Map<string, ListMappingRule[]>();
  for (const rule of runtime.enabledRules) {
    if (rule.syncMode !== 'add_and_remove') continue;
    const arr = removeRulesByTwentyList.get(rule.twentyListId) ?? [];
    arr.push(rule);
    removeRulesByTwentyList.set(rule.twentyListId, arr);
  }

  if (removeRulesByTwentyList.size === 0) {
    return { skipped: 'no_remove_rules' };
  }

  const candidatePairs: Array<{ personId: string; listId: string }> = [];
  for (const evt of events) {
    const side = evt.properties?.before ?? evt.properties?.after;
    const personId = typeof side?.personId === 'string' ? side.personId : '';
    const listId = typeof side?.listId === 'string' ? side.listId : '';
    if (!personId || !listId) continue;
    if (!removeRulesByTwentyList.has(listId)) continue;
    candidatePairs.push({ personId, listId });
  }

  if (candidatePairs.length === 0) {
    return { removed: 0, skipped: events.length };
  }

  try {
    const uniquePersonIds = Array.from(new Set(candidatePairs.map((p) => p.personId)));
    const emailByPersonId = new Map<string, string | null>();

    await runWithConcurrency(uniquePersonIds, LIST_REMOVE_CONCURRENCY, async (personId) => {
      if (deps.reader.fetchPersonEmailIncludingDeleted) {
        const email = await deps.reader.fetchPersonEmailIncludingDeleted(personId);
        emailByPersonId.set(personId, email);
        return;
      }
      const people = await deps.reader.fetchPeopleByIds([personId], runtime.fieldMapping);
      const primary = (people[0]?.emails as Record<string, unknown> | undefined)
        ?.primaryEmail;
      emailByPersonId.set(personId, normalizeAndValidateEmail(primary));
    });

    const removalsByTarget = new Map<string, Set<string>>();
    let skippedMissingPerson = 0;

    for (const pair of candidatePairs) {
      const email = emailByPersonId.get(pair.personId) ?? null;
      if (!email) {
        skippedMissingPerson += 1;
        continue;
      }
      const rules = removeRulesByTwentyList.get(pair.listId) ?? [];
      for (const rule of rules) {
        const set = removalsByTarget.get(rule.notifuseListId) ?? new Set<string>();
        set.add(email);
        removalsByTarget.set(rule.notifuseListId, set);
      }
    }

    const totalPairs = Array.from(removalsByTarget.values()).reduce(
      (sum, set) => sum + set.size,
      0,
    );
    if (totalPairs === 0) {
      return { removed: 0, skippedMissingPerson };
    }

    const enabledTwentyListIdsByTarget = getEnabledTwentyListIdsByTarget(
      runtime.enabledRules,
    );

    if (totalPairs > LIST_REMOVE_DIRECT_THRESHOLD) {
      const enqueued = await enqueueRemoveBatches({
        removalsByTarget,
        enabledTwentyListIdsByTarget,
        mappingRevision: runtime.listMapping.revision,
        workspaceId: runtime.workspaceId,
        deps,
      });
      return { queued: true, enqueued, skippedMissingPerson };
    }

    let removed = 0;
    let skippedStillActive = 0;
    let skippedOptOut = 0;
    let skippedNotFound = 0;
    let failed = 0;

    for (const [notifuseListId, emailSet] of removalsByTarget.entries()) {
      const res = await safeRemoveEmailsFromTargetList({
        emails: Array.from(emailSet),
        notifuseListId,
        enabledTwentyListIdsForTarget:
          enabledTwentyListIdsByTarget.get(notifuseListId) ?? [],
        reader: deps.reader,
        client: runtime.client,
      });
      removed += res.removed;
      skippedStillActive += res.skippedStillActive;
      skippedOptOut += res.skippedOptOut;
      skippedNotFound += res.skippedNotFound;
      failed += res.failed;
    }

    return {
      removed,
      skippedStillActive,
      skippedOptOut,
      skippedNotFound,
      skippedMissingPerson,
      failed,
    };
  } catch (err) {
    return rethrowIfRetryable(err);
  }
};

export const handleListMemberUpdatedEvents = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const addEvents: GenericRecordEventItem[] = [];
  const removeEvents: GenericRecordEventItem[] = [];

  for (const evt of events) {
    const before = evt.properties?.before;
    const after = evt.properties?.after;
    const beforePersonId = typeof before?.personId === 'string' ? before.personId : '';
    const afterPersonId = typeof after?.personId === 'string' ? after.personId : '';
    const beforeListId = typeof before?.listId === 'string' ? before.listId : '';
    const afterListId = typeof after?.listId === 'string' ? after.listId : '';

    if (beforePersonId === afterPersonId && beforeListId === afterListId) {
      continue;
    }

    if (afterPersonId && afterListId) {
      addEvents.push({
        recordId: evt.recordId,
        properties: { after },
      });
    }
    if (beforePersonId && beforeListId) {
      removeEvents.push({
        recordId: evt.recordId,
        properties: { before },
      });
    }
  }

  const addResult =
    addEvents.length > 0
      ? await handleListMemberAddedEvents(addEvents, deps)
      : { skipped: 'no_add_changes' };
  const removeResult =
    removeEvents.length > 0
      ? await handleListMemberRemovedEvents(removeEvents, deps)
      : { skipped: 'no_remove_changes' };

  return { addResult, removeResult };
};

export const handlePeopleUpdatedForMappedLists = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
  opts: { filterByUpdatedFields?: boolean; onlyEmailTransitions?: boolean } = {},
) => {
  const runtime = loadListSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };
  if (!deps.reader.listMappedListIdsForPeople) {
    return { skipped: 'reader_unsupported' };
  }

  const { personFields } = getMappedFieldsByObject(runtime.fieldMapping);
  const meaningfulPersonFields = new Set(
    Array.from(personFields).filter((field) => field !== 'updatedAt' && field !== 'id'),
  );

  const candidateIds: string[] = [];
  const oldEmailByPersonId = new Map<string, string>();
  const newEmailByPersonId = new Map<string, string | null>();

  for (const evt of events) {
    const id =
      evt.recordId ??
      (typeof evt.properties?.after?.id === 'string'
        ? evt.properties.after.id
        : undefined);
    if (!id) continue;

    const beforeEmail = normalizeAndValidateEmail(
      (evt.properties?.before?.emails as Record<string, unknown> | undefined)
        ?.primaryEmail,
    );
    const afterEmail = normalizeAndValidateEmail(
      (evt.properties?.after?.emails as Record<string, unknown> | undefined)
        ?.primaryEmail,
    );
    const emailChanged = beforeEmail !== afterEmail;

    if (opts.onlyEmailTransitions && !emailChanged) {
      continue;
    }

    if (opts.filterByUpdatedFields && !emailChanged) {
      const updated = evt.properties?.updatedFields;
      if (Array.isArray(updated) && updated.length > 0) {
        const touchesMapped = updated.some((field) =>
          meaningfulPersonFields.has(field),
        );
        if (!touchesMapped) continue;
      }
    }

    candidateIds.push(id);
    if (beforeEmail && beforeEmail !== afterEmail) {
      oldEmailByPersonId.set(id, beforeEmail);
    }
    if (evt.properties?.after) {
      newEmailByPersonId.set(id, afterEmail);
    }
  }

  if (candidateIds.length === 0) {
    return { synced: 0, removedOldEmails: 0, skipped: events.length };
  }

  try {
    const allMappedTwentyListIds = Array.from(
      new Set(runtime.enabledRules.map((rule) => rule.twentyListId)),
    );
    const membershipsByPerson = await deps.reader.listMappedListIdsForPeople(
      candidateIds,
      allMappedTwentyListIds,
    );

    if (membershipsByPerson.size === 0) {
      return { synced: 0, removedOldEmails: 0, skipped: candidateIds.length };
    }

    const rulesByTwentyList = new Map<string, ListMappingRule[]>();
    for (const rule of runtime.enabledRules) {
      const arr = rulesByTwentyList.get(rule.twentyListId) ?? [];
      arr.push(rule);
      rulesByTwentyList.set(rule.twentyListId, arr);
    }

    const listCache = new Map<string, NotifuseList | null>();
    const personIdsByNotifuseList = new Map<string, Set<string>>();
    const allAddPersonIds = new Set<string>();
    const removalsByTarget = new Map<string, Set<string>>();

    for (const [personId, twentyListIds] of membershipsByPerson.entries()) {
      const oldEmail = oldEmailByPersonId.get(personId);
      const knownAfterEmail = newEmailByPersonId.has(personId)
        ? newEmailByPersonId.get(personId)
        : undefined;

      for (const twentyListId of twentyListIds) {
        for (const rule of rulesByTwentyList.get(twentyListId) ?? []) {
          if (oldEmail && rule.syncMode === 'add_and_remove') {
            const set = removalsByTarget.get(rule.notifuseListId) ?? new Set<string>();
            set.add(oldEmail);
            removalsByTarget.set(rule.notifuseListId, set);
          }

          if (knownAfterEmail === null) {
            continue;
          }

          const validation = await validateNotifuseTargetList(
            runtime.client,
            rule,
            listCache,
          );
          if (!validation.allowed) continue;

          const set =
            personIdsByNotifuseList.get(rule.notifuseListId) ?? new Set<string>();
          set.add(personId);
          personIdsByNotifuseList.set(rule.notifuseListId, set);
          allAddPersonIds.add(personId);
        }
      }
    }

    let synced = 0;
    let failed = 0;
    if (allAddPersonIds.size > 0) {
      const activePeople = await deps.reader.fetchPeopleByIds(
        Array.from(allAddPersonIds),
        runtime.fieldMapping,
      );
      const { payloadsByPersonId } = await hydrateContactsForPeople(
        activePeople,
        runtime.fieldMapping,
        deps.reader,
      );

      for (const [notifuseListId, pidSet] of personIdsByNotifuseList.entries()) {
        const payloads: NotifuseContactInput[] = [];
        for (const pid of pidSet) {
          const contact = payloadsByPersonId.get(pid);
          if (contact) payloads.push(contact);
        }
        const res = await importAndSampleVerifyForList(
          payloads,
          notifuseListId,
          runtime.client,
        );
        synced += res.synced;
        failed += res.failed;
      }
    }

    let removedOldEmails = 0;
    if (removalsByTarget.size > 0) {
      const enabledTwentyListIdsByTarget = getEnabledTwentyListIdsByTarget(
        runtime.enabledRules,
      );
      for (const [notifuseListId, emailSet] of removalsByTarget.entries()) {
        const res = await safeRemoveEmailsFromTargetList({
          emails: Array.from(emailSet),
          notifuseListId,
          enabledTwentyListIdsForTarget:
            enabledTwentyListIdsByTarget.get(notifuseListId) ?? [],
          reader: deps.reader,
          client: runtime.client,
        });
        removedOldEmails += res.removed;
      }
    }

    return { synced, failed, removedOldEmails };
  } catch (err) {
    return rethrowIfRetryable(err);
  }
};

export const handlePeopleDeletedForMappedLists = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadListSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const removeRules = runtime.enabledRules.filter(
    (rule) => rule.syncMode === 'add_and_remove',
  );
  if (removeRules.length === 0) {
    return { skipped: 'no_remove_rules' };
  }

  const emailByPersonId = new Map<string, string>();
  const personIdsNeedingLookup: string[] = [];

  for (const evt of events) {
    const before = evt.properties?.before;
    const personId =
      evt.recordId ?? (typeof before?.id === 'string' ? before.id : '');
    if (!personId) continue;

    const beforeEmail = normalizeAndValidateEmail(
      (before?.emails as Record<string, unknown> | undefined)?.primaryEmail,
    );
    if (beforeEmail) {
      emailByPersonId.set(personId, beforeEmail);
    } else {
      personIdsNeedingLookup.push(personId);
    }
  }

  try {
    if (personIdsNeedingLookup.length > 0 && deps.reader.fetchPersonEmailIncludingDeleted) {
      await runWithConcurrency(
        Array.from(new Set(personIdsNeedingLookup)),
        LIST_REMOVE_CONCURRENCY,
        async (personId) => {
          const email = await deps.reader.fetchPersonEmailIncludingDeleted?.(personId);
          if (email) emailByPersonId.set(personId, email);
        },
      );
    }

    const personIds = Array.from(emailByPersonId.keys());
    if (personIds.length === 0) {
      return { removed: 0, skipped: events.length };
    }

    const removeTwentyListIds = Array.from(
      new Set(removeRules.map((rule) => rule.twentyListId)),
    );
    const membershipsByPerson = deps.reader.listMappedListIdsForPeople
      ? await deps.reader.listMappedListIdsForPeople(personIds, removeTwentyListIds)
      : new Map<string, string[]>();

    const rulesByTwentyList = new Map<string, ListMappingRule[]>();
    for (const rule of removeRules) {
      const arr = rulesByTwentyList.get(rule.twentyListId) ?? [];
      arr.push(rule);
      rulesByTwentyList.set(rule.twentyListId, arr);
    }

    const removalsByTarget = new Map<string, Set<string>>();
    for (const [personId, twentyListIds] of membershipsByPerson.entries()) {
      const email = emailByPersonId.get(personId);
      if (!email) continue;
      for (const twentyListId of twentyListIds) {
        for (const rule of rulesByTwentyList.get(twentyListId) ?? []) {
          const set = removalsByTarget.get(rule.notifuseListId) ?? new Set<string>();
          set.add(email);
          removalsByTarget.set(rule.notifuseListId, set);
        }
      }
    }

    if (removalsByTarget.size === 0) {
      return { removed: 0, skipped: personIds.length };
    }

    const enabledTwentyListIdsByTarget = getEnabledTwentyListIdsByTarget(
      runtime.enabledRules,
    );
    const totalPairs = Array.from(removalsByTarget.values()).reduce(
      (sum, set) => sum + set.size,
      0,
    );
    if (totalPairs > LIST_REMOVE_DIRECT_THRESHOLD) {
      const enqueued = await enqueueRemoveBatches({
        removalsByTarget,
        enabledTwentyListIdsByTarget,
        mappingRevision: runtime.listMapping.revision,
        workspaceId: runtime.workspaceId,
        deps,
      });
      return { queued: true, enqueued };
    }

    let removed = 0;
    let skippedOptOut = 0;
    for (const [notifuseListId, emailSet] of removalsByTarget.entries()) {
      const res = await safeRemoveEmailsFromTargetList({
        emails: Array.from(emailSet),
        notifuseListId,
        enabledTwentyListIdsForTarget:
          enabledTwentyListIdsByTarget.get(notifuseListId) ?? [],
        reader: deps.reader,
        client: runtime.client,
      });
      removed += res.removed;
      skippedOptOut += res.skippedOptOut;
    }

    return { removed, skippedOptOut };
  } catch (err) {
    return rethrowIfRetryable(err);
  }
};

export const handlePeopleDestroyedForMappedLists = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) => {
  const runtime = loadListSyncRuntime(deps);
  if (!runtime.ready) return { skipped: runtime.reason };

  const removeRules = runtime.enabledRules.filter(
    (rule) => rule.syncMode === 'add_and_remove',
  );
  if (removeRules.length === 0) {
    return { skipped: 'no_remove_rules' };
  }

  const emails = new Set<string>();
  for (const evt of events) {
    const email = normalizeAndValidateEmail(
      (evt.properties?.before?.emails as Record<string, unknown> | undefined)
        ?.primaryEmail,
    );
    if (email) emails.add(email);
  }
  if (emails.size === 0) {
    return { removed: 0, skipped: events.length };
  }

  // PostgreSQL ON DELETE CASCADE already removed messageListMember rows, so check
  // each add_and_remove destination list safely (never calling contacts.delete).
  const distinctTargets = Array.from(
    new Set(removeRules.map((rule) => rule.notifuseListId)),
  );
  const enabledTwentyListIdsByTarget = getEnabledTwentyListIdsByTarget(
    runtime.enabledRules,
  );
  const removalsByTarget = new Map<string, Set<string>>();
  for (const target of distinctTargets) {
    removalsByTarget.set(target, new Set(emails));
  }

  try {
    const totalPairs = distinctTargets.length * emails.size;
    if (totalPairs > LIST_REMOVE_DIRECT_THRESHOLD) {
      const enqueued = await enqueueRemoveBatches({
        removalsByTarget,
        enabledTwentyListIdsByTarget,
        mappingRevision: runtime.listMapping.revision,
        workspaceId: runtime.workspaceId,
        deps,
      });
      return { queued: true, enqueued };
    }

    let removed = 0;
    let skippedOptOut = 0;
    for (const [notifuseListId, emailSet] of removalsByTarget.entries()) {
      const res = await safeRemoveEmailsFromTargetList({
        emails: Array.from(emailSet),
        notifuseListId,
        enabledTwentyListIdsForTarget:
          enabledTwentyListIdsByTarget.get(notifuseListId) ?? [],
        reader: deps.reader,
        client: runtime.client,
      });
      removed += res.removed;
      skippedOptOut += res.skippedOptOut;
    }

    return { removed, skippedOptOut };
  } catch (err) {
    return rethrowIfRetryable(err);
  }
};

export const handlePeopleRestoredForMappedLists = async (
  events: GenericRecordEventItem[],
  deps: SyncRuntimeDeps,
) =>
  handlePeopleUpdatedForMappedLists(events, deps, {
    filterByUpdatedFields: false,
  });

export const startMappedListsSyncRun = async (
  deps: SyncRuntimeDeps,
  mode: ListSyncRunMode,
): Promise<
  | { started: true; runId: string }
  | { started: false; reason: string; runId?: string | null }
> => {
  const runtime = loadListSyncRuntime(deps);
  if (!runtime.ready) {
    return { started: false, reason: runtime.reason };
  }

  const nowMs = (deps.now ?? Date.now)();
  const currentStatus = await readListSyncStatus(deps.kv);
  const updatedAfter =
    mode === 'incremental'
      ? (currentStatus.lastListSyncAt ??
        new Date(nowMs - LIST_NIGHTLY_DEFAULT_WINDOW_MS).toISOString())
      : null;
  const advanceCursorTo = new Date(nowMs - LIST_NIGHTLY_OVERLAP_MS).toISOString();
  const runId = `l_${mode}_${nowMs}`;

  const acquired = await startListSyncRun(deps.kv, {
    runId,
    mode,
    mappingRevision: runtime.listMapping.revision,
    workspaceId: runtime.workspaceId,
    now: nowMs,
  });

  if (!acquired.started) {
    return {
      started: false,
      reason: 'list_sync_already_in_progress',
      runId: acquired.status.runId,
    };
  }

  try {
    await deps.enqueueJobs({
      logicFunctionUniversalIdentifier:
        SYNC_MAPPED_LISTS_WORKER_UNIVERSAL_IDENTIFIER,
      jobs: [
        {
          jobId: makeSafeJobId('lsync', runId, 'r0_p0'),
          payload: {
            mode,
            runId,
            mappingRevision: runtime.listMapping.revision,
            workspaceId: runtime.workspaceId,
            ruleIndex: 0,
            pageIndex: 0,
            cursor: null,
            updatedAfter,
            advanceCursorTo,
          } satisfies SyncMappedListsWorkerPayload,
        },
      ],
      retryLimit: 3,
      limiter: SYNC_WORKER_LIMITER,
    });
  } catch (err) {
    await releaseListSyncLock(
      deps.kv,
      runId,
      err instanceof Error ? err.message : 'Failed to enqueue list sync job',
      (deps.now ?? Date.now)(),
    );
    throw err;
  }

  return { started: true, runId };
};

export const handleNightlyMappedListsCron = async (deps: SyncRuntimeDeps) =>
  startMappedListsSyncRun(deps, 'incremental');

export const handleSyncMappedListsWorker = async (
  payload: SyncMappedListsWorkerPayload,
  deps: SyncRuntimeDeps,
) => {
  const rawListMapping = parseListMappingJson(deps.env.LIST_MAPPING_JSON);
  if (rawListMapping.ok && rawListMapping.config.revision < payload.mappingRevision) {
    throw new RetryableLogicFunctionError(
      `Waiting for list mapping revision ${payload.mappingRevision} to propagate (saw ${rawListMapping.config.revision})`,
    );
  }

  const runtime = loadListSyncRuntime(deps);
  if (!runtime.ready) {
    return { skipped: runtime.reason };
  }

  if (runtime.workspaceId !== payload.workspaceId) {
    if (payload.mode !== 'remove_batch') {
      await finishListSyncRun(deps.kv, {
        runId: payload.runId,
        lastError: 'Stopped because Notifuse workspace changed',
        now: (deps.now ?? Date.now)(),
      });
    }
    return { skipped: 'workspace_changed' };
  }

  if (runtime.listMapping.revision < payload.mappingRevision) {
    throw new RetryableLogicFunctionError(
      `Waiting for list mapping revision ${payload.mappingRevision} to propagate (saw ${runtime.listMapping.revision})`,
    );
  }

  if (runtime.listMapping.revision > payload.mappingRevision) {
    if (payload.mode !== 'remove_batch') {
      await finishListSyncRun(deps.kv, {
        runId: payload.runId,
        lastError: 'Stopped because list mapping configuration changed',
        now: (deps.now ?? Date.now)(),
      });
    }
    return { skipped: 'mapping_revision_changed' };
  }

  if (payload.mode === 'remove_batch') {
    if (!payload.notifuseListId || !Array.isArray(payload.emails)) {
      return { skipped: 'invalid_remove_batch' };
    }
    try {
      const enabledTwentyListIdsByTarget = getEnabledTwentyListIdsByTarget(
        runtime.enabledRules,
      );
      return await safeRemoveEmailsFromTargetList({
        emails: payload.emails,
        notifuseListId: payload.notifuseListId,
        enabledTwentyListIdsForTarget:
          enabledTwentyListIdsByTarget.get(payload.notifuseListId) ??
          payload.twentyListIds ??
          [],
        reader: deps.reader,
        client: runtime.client,
      });
    } catch (err) {
      return rethrowIfRetryable(err);
    }
  }

  const currentStatus = await readListSyncStatus(deps.kv);
  if (currentStatus.runId && currentStatus.runId !== payload.runId) {
    return { skipped: 'superseded_run' };
  }

  const rule = runtime.enabledRules[payload.ruleIndex];
  if (!rule) {
    await finishListSyncRun(deps.kv, {
      runId: payload.runId,
      lastError: null,
      advanceCursorTo: payload.advanceCursorTo ?? null,
      now: (deps.now ?? Date.now)(),
    });
    return { completed: true };
  }

  if (!deps.reader.listMessageListMembersPage) {
    throw new Error('Twenty reader does not support listMessageListMembersPage');
  }

  try {
    const listCache = new Map<string, NotifuseList | null>();
    const validation = await validateNotifuseTargetList(
      runtime.client,
      rule,
      listCache,
    );

    let synced = 0;
    let skipped = 0;
    let failed = 0;
    let unverified = 0;
    let nextRuleIndex = payload.ruleIndex;
    let nextPageIndex = payload.pageIndex + 1;
    let nextCursor: string | null = null;
    let hasMoreWork = false;

    if (!validation.allowed) {
      skipped = 1;
      nextRuleIndex = payload.ruleIndex + 1;
      nextPageIndex = 0;
      nextCursor = null;
      hasMoreWork = nextRuleIndex < runtime.enabledRules.length;
    } else {
      const page = await deps.reader.listMessageListMembersPage({
        listId: rule.twentyListId,
        updatedAfter:
          payload.mode === 'incremental' ? (payload.updatedAfter ?? null) : null,
        cursor: payload.cursor ?? null,
      });

      const personIds = Array.from(
        new Set(page.records.map((m) => m.personId).filter(Boolean)),
      );

      if (personIds.length > 0) {
        const activePeople = await deps.reader.fetchPeopleByIds(
          personIds,
          runtime.fieldMapping,
        );
        const trashedSkipped = Math.max(0, personIds.length - activePeople.length);
        const { payloadsByPersonId, skipped: noEmailSkipped } =
          await hydrateContactsForPeople(
            activePeople,
            runtime.fieldMapping,
            deps.reader,
          );
        skipped = trashedSkipped + noEmailSkipped;

        const payloads = Array.from(payloadsByPersonId.values());
        const importRes = await importAndSampleVerifyForList(
          payloads,
          rule.notifuseListId,
          runtime.client,
        );
        synced = importRes.synced;
        failed = importRes.failed;
        unverified = importRes.unverified;
      }

      if (page.hasNextPage && page.endCursor) {
        nextRuleIndex = payload.ruleIndex;
        nextPageIndex = payload.pageIndex + 1;
        nextCursor = page.endCursor;
        hasMoreWork = true;
      } else {
        nextRuleIndex = payload.ruleIndex + 1;
        nextPageIndex = 0;
        nextCursor = null;
        hasMoreWork = nextRuleIndex < runtime.enabledRules.length;
      }
    }

    await updateListSyncHeartbeat(deps.kv, {
      runId: payload.runId,
      syncedDelta: synced,
      skippedDelta: skipped,
      errorDelta: failed,
      unverifiedDelta: unverified,
      now: (deps.now ?? Date.now)(),
    });

    if (hasMoreWork) {
      await deps.enqueueJobs({
        logicFunctionUniversalIdentifier:
          SYNC_MAPPED_LISTS_WORKER_UNIVERSAL_IDENTIFIER,
        jobs: [
          {
            jobId: makeSafeJobId(
              'lsync',
              payload.runId,
              `r${nextRuleIndex}_p${nextPageIndex}`,
            ),
            payload: {
              ...payload,
              ruleIndex: nextRuleIndex,
              pageIndex: nextPageIndex,
              cursor: nextCursor,
            } satisfies SyncMappedListsWorkerPayload,
          },
        ],
        retryLimit: 3,
        limiter: SYNC_WORKER_LIMITER,
      });
    } else {
      await finishListSyncRun(deps.kv, {
        runId: payload.runId,
        lastError: null,
        advanceCursorTo: payload.advanceCursorTo ?? null,
        now: (deps.now ?? Date.now)(),
      });
    }

    return {
      ruleIndex: payload.ruleIndex,
      synced,
      skipped,
      failed,
      unverified,
      hasMoreWork,
    };
  } catch (err) {
    if (err instanceof NotifuseApiError && err.isRetryable) {
      throw new RetryableLogicFunctionError(err.message);
    }
    await finishListSyncRun(deps.kv, {
      runId: payload.runId,
      lastError: err instanceof Error ? err.message : 'Mapped list sync worker failed',
      now: (deps.now ?? Date.now)(),
    });
    throw err;
  }
};
