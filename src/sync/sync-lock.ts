export interface KvStoreLike {
  get<TValue = unknown>(key: string): Promise<TValue | null>;
  set<TValue>(key: string, value: TValue): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export type SyncMode = 'full' | 'incremental' | 'company';

export interface SyncStatusState {
  inProgress: boolean;
  runId: string | null;
  mode: SyncMode | null;
  mappingRevision: number | null;
  startedAt: number | null;
  heartbeatAt: number | null;
  finishedAt: number | null;
  syncedCount: number;
  errorCount: number;
  lastError: string | null;
  lastNightlySyncAt: string | null;
}

export const SYNC_STATUS_KV_KEY = 'sync-status';
export const SYNC_LEASE_STALE_MS = 5 * 60_000;

export const EMPTY_SYNC_STATUS: SyncStatusState = {
  inProgress: false,
  runId: null,
  mode: null,
  mappingRevision: null,
  startedAt: null,
  heartbeatAt: null,
  finishedAt: null,
  syncedCount: 0,
  errorCount: 0,
  lastError: null,
  lastNightlySyncAt: null,
};

export const isSyncLeaseActive = (
  status: SyncStatusState | null,
  now = Date.now(),
): boolean => {
  if (!status?.inProgress) return false;
  const lastBeat = status.heartbeatAt ?? status.startedAt ?? 0;
  return now - lastBeat < SYNC_LEASE_STALE_MS;
};

export const readSyncStatus = async (
  store: KvStoreLike,
): Promise<SyncStatusState> => {
  const existing = await store.get<SyncStatusState>(SYNC_STATUS_KV_KEY);
  return existing ? { ...EMPTY_SYNC_STATUS, ...existing } : { ...EMPTY_SYNC_STATUS };
};

export const startSyncRun = async (
  store: KvStoreLike,
  params: {
    runId: string;
    mode: SyncMode;
    mappingRevision: number;
    now?: number;
  },
): Promise<{ started: true; status: SyncStatusState } | { started: false; status: SyncStatusState }> => {
  const now = params.now ?? Date.now();
  const current = await readSyncStatus(store);
  if (isSyncLeaseActive(current, now)) {
    return { started: false, status: current };
  }

  const next: SyncStatusState = {
    ...current,
    inProgress: true,
    runId: params.runId,
    mode: params.mode,
    mappingRevision: params.mappingRevision,
    startedAt: now,
    heartbeatAt: now,
    syncedCount: 0,
    errorCount: 0,
    lastError: null,
  };
  await store.set(SYNC_STATUS_KV_KEY, next);
  return { started: true, status: next };
};

export const updateSyncHeartbeat = async (
  store: KvStoreLike,
  params: {
    runId: string;
    syncedDelta: number;
    errorDelta: number;
    now?: number;
  },
): Promise<SyncStatusState> => {
  const now = params.now ?? Date.now();
  const current = await readSyncStatus(store);
  const next: SyncStatusState = {
    ...current,
    heartbeatAt: now,
    syncedCount: current.syncedCount + params.syncedDelta,
    errorCount: current.errorCount + params.errorDelta,
  };
  await store.set(SYNC_STATUS_KV_KEY, next);
  return next;
};

export const finishSyncRun = async (
  store: KvStoreLike,
  params: {
    runId: string;
    lastError?: string | null;
    advanceNightlyCursorTo?: string | null;
    now?: number;
  },
): Promise<SyncStatusState> => {
  const now = params.now ?? Date.now();
  const current = await readSyncStatus(store);
  if (current.runId && current.runId !== params.runId) {
    return current;
  }

  const next: SyncStatusState = {
    ...current,
    inProgress: false,
    heartbeatAt: now,
    finishedAt: now,
    lastError: params.lastError ?? null,
    lastNightlySyncAt:
      params.advanceNightlyCursorTo && !params.lastError
        ? params.advanceNightlyCursorTo
        : current.lastNightlySyncAt,
  };
  await store.set(SYNC_STATUS_KV_KEY, next);
  return next;
};

/**
 * Generates a Twenty 2.65-safe jobId (strictly alphanumeric, dash, underscore; no colons).
 */
export const makeSafeJobId = (...parts: Array<string | number>): string =>
  parts
    .map((part) => String(part).replace(/[^A-Za-z0-9_-]/g, '_'))
    .join('-')
    .slice(0, 120);
