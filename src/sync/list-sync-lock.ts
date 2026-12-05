import { SYNC_LEASE_STALE_MS, type KvStoreLike } from 'src/sync/sync-lock';

export type ListSyncRunMode = 'full' | 'incremental';

export interface ListSyncStatusState {
  inProgress: boolean;
  runId: string | null;
  mode: ListSyncRunMode | null;
  mappingRevision: number | null;
  workspaceId: string | null;
  startedAt: number | null;
  heartbeatAt: number | null;
  finishedAt: number | null;
  syncedCount: number;
  skippedCount: number;
  errorCount: number;
  unverifiedCount: number;
  lastError: string | null;
  lastListSyncAt: string | null;
}

export const LIST_SYNC_STATUS_KV_KEY = 'list-sync-status';

export const EMPTY_LIST_SYNC_STATUS: ListSyncStatusState = {
  inProgress: false,
  runId: null,
  mode: null,
  mappingRevision: null,
  workspaceId: null,
  startedAt: null,
  heartbeatAt: null,
  finishedAt: null,
  syncedCount: 0,
  skippedCount: 0,
  errorCount: 0,
  unverifiedCount: 0,
  lastError: null,
  lastListSyncAt: null,
};

export const isListSyncLeaseActive = (
  status: ListSyncStatusState | null,
  now = Date.now(),
): boolean => {
  if (!status?.inProgress) return false;
  const lastBeat = status.heartbeatAt ?? status.startedAt ?? 0;
  return now - lastBeat < SYNC_LEASE_STALE_MS;
};

export const readListSyncStatus = async (
  store: KvStoreLike,
): Promise<ListSyncStatusState> => {
  const existing = await store.get<ListSyncStatusState>(LIST_SYNC_STATUS_KV_KEY);
  return existing
    ? { ...EMPTY_LIST_SYNC_STATUS, ...existing }
    : { ...EMPTY_LIST_SYNC_STATUS };
};

export const startListSyncRun = async (
  store: KvStoreLike,
  params: {
    runId: string;
    mode: ListSyncRunMode;
    mappingRevision: number;
    workspaceId: string;
    now?: number;
  },
): Promise<
  | { started: true; status: ListSyncStatusState }
  | { started: false; status: ListSyncStatusState }
> => {
  const now = params.now ?? Date.now();
  const current = await readListSyncStatus(store);
  if (isListSyncLeaseActive(current, now)) {
    return { started: false, status: current };
  }

  const next: ListSyncStatusState = {
    ...current,
    inProgress: true,
    runId: params.runId,
    mode: params.mode,
    mappingRevision: params.mappingRevision,
    workspaceId: params.workspaceId,
    startedAt: now,
    heartbeatAt: now,
    syncedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    unverifiedCount: 0,
    lastError: null,
  };
  await store.set(LIST_SYNC_STATUS_KV_KEY, next);
  return { started: true, status: next };
};

export const updateListSyncHeartbeat = async (
  store: KvStoreLike,
  params: {
    runId: string;
    syncedDelta: number;
    skippedDelta?: number;
    errorDelta: number;
    unverifiedDelta?: number;
    now?: number;
  },
): Promise<{ updated: boolean; status: ListSyncStatusState }> => {
  const now = params.now ?? Date.now();
  const current = await readListSyncStatus(store);
  if (current.runId && current.runId !== params.runId) {
    return { updated: false, status: current };
  }

  const next: ListSyncStatusState = {
    ...current,
    heartbeatAt: now,
    syncedCount: current.syncedCount + params.syncedDelta,
    skippedCount: current.skippedCount + (params.skippedDelta ?? 0),
    errorCount: current.errorCount + params.errorDelta,
    unverifiedCount: current.unverifiedCount + (params.unverifiedDelta ?? 0),
  };
  await store.set(LIST_SYNC_STATUS_KV_KEY, next);
  return { updated: true, status: next };
};

export const finishListSyncRun = async (
  store: KvStoreLike,
  params: {
    runId: string;
    lastError?: string | null;
    advanceCursorTo?: string | null;
    now?: number;
  },
): Promise<ListSyncStatusState> => {
  const now = params.now ?? Date.now();
  const current = await readListSyncStatus(store);
  if (current.runId && current.runId !== params.runId) {
    return current;
  }

  const next: ListSyncStatusState = {
    ...current,
    inProgress: false,
    heartbeatAt: now,
    finishedAt: now,
    lastError: params.lastError ?? null,
    lastListSyncAt:
      params.advanceCursorTo && !params.lastError
        ? params.advanceCursorTo
        : current.lastListSyncAt,
  };
  await store.set(LIST_SYNC_STATUS_KV_KEY, next);
  return next;
};

export const releaseListSyncLock = async (
  store: KvStoreLike,
  runId: string,
  lastError: string,
  now = Date.now(),
): Promise<ListSyncStatusState> =>
  finishListSyncRun(store, { runId, lastError, now });
