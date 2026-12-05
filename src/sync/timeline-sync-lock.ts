import { SYNC_LEASE_STALE_MS, type KvStoreLike } from 'src/sync/sync-lock';
import { type TimelinePollStreamName } from 'src/sync/timeline-config-schema';

export type TimelineSyncTrigger = 'cron' | 'manual' | 'send_transactional' | 'followup';

export interface TimelinePendingDrain {
  lowerBoundIso: string;
  upperBoundIso: string;
  createdAfterIso: string;
  nextCursor: string;
  pagesScanned: number;
}

export interface TimelineStreamCursorState {
  cursor: string;
  activatedAt: string;
  pendingDrain: TimelinePendingDrain | null;
  truncatedAt: string | null;
}

export interface TimelineSyncStatusState {
  inProgress: boolean;
  runId: string | null;
  trigger: TimelineSyncTrigger | null;
  configRevision: number | null;
  endpointKeyHash: string | null;
  startedAt: number | null;
  heartbeatAt: number | null;
  finishedAt: number | null;
  createdCount: number;
  dedupedCount: number;
  skippedCount: number;
  errorCount: number;
  truncatedStreams: TimelinePollStreamName[];
  lastError: string | null;
  lastWarning: string | null;
  pendingFollowUp: boolean;
  enabledStreams: TimelinePollStreamName[];
  streams: Partial<Record<TimelinePollStreamName, TimelineStreamCursorState>>;
}

export const TIMELINE_SYNC_STATUS_KV_KEY = 'timeline-sync-status';

export const EMPTY_TIMELINE_SYNC_STATUS: TimelineSyncStatusState = {
  inProgress: false,
  runId: null,
  trigger: null,
  configRevision: null,
  endpointKeyHash: null,
  startedAt: null,
  heartbeatAt: null,
  finishedAt: null,
  createdCount: 0,
  dedupedCount: 0,
  skippedCount: 0,
  errorCount: 0,
  truncatedStreams: [],
  lastError: null,
  lastWarning: null,
  pendingFollowUp: false,
  enabledStreams: [],
  streams: {},
};

export const isTimelineSyncLeaseActive = (
  status: TimelineSyncStatusState | null,
  now = Date.now(),
): boolean => {
  if (!status?.inProgress) return false;
  const lastBeat = status.heartbeatAt ?? status.startedAt ?? 0;
  return now - lastBeat < SYNC_LEASE_STALE_MS;
};

export const readTimelineSyncStatus = async (
  store: KvStoreLike,
): Promise<TimelineSyncStatusState> => {
  const existing = await store.get<TimelineSyncStatusState>(
    TIMELINE_SYNC_STATUS_KV_KEY,
  );
  if (!existing) {
    return {
      ...EMPTY_TIMELINE_SYNC_STATUS,
      truncatedStreams: [],
      enabledStreams: [],
      streams: {},
    };
  }
  return {
    ...EMPTY_TIMELINE_SYNC_STATUS,
    ...existing,
    truncatedStreams: Array.isArray(existing.truncatedStreams)
      ? existing.truncatedStreams
      : [],
    enabledStreams: Array.isArray(existing.enabledStreams)
      ? existing.enabledStreams
      : [],
    streams:
      existing.streams && typeof existing.streams === 'object'
        ? { ...existing.streams }
        : {},
  };
};

export const startTimelineSyncLease = async (
  store: KvStoreLike,
  params: {
    runId: string;
    trigger: TimelineSyncTrigger;
    configRevision: number;
    endpointKeyHash: string;
    now?: number;
  },
): Promise<
  | { started: true; status: TimelineSyncStatusState }
  | { started: false; status: TimelineSyncStatusState }
> => {
  const now = params.now ?? Date.now();
  const current = await readTimelineSyncStatus(store);
  if (isTimelineSyncLeaseActive(current, now)) {
    return { started: false, status: current };
  }

  const endpointChanged =
    current.endpointKeyHash !== null &&
    current.endpointKeyHash !== params.endpointKeyHash;

  const next: TimelineSyncStatusState = {
    ...current,
    inProgress: true,
    runId: params.runId,
    trigger: params.trigger,
    configRevision: params.configRevision,
    endpointKeyHash: params.endpointKeyHash,
    startedAt: now,
    heartbeatAt: now,
    createdCount: 0,
    dedupedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    truncatedStreams: [],
    lastError: null,
    lastWarning: null,
    pendingFollowUp: false,
    ...(endpointChanged ? { enabledStreams: [], streams: {} } : {}),
  };
  await store.set(TIMELINE_SYNC_STATUS_KV_KEY, next);
  return { started: true, status: next };
};

export const markTimelineSyncPendingFollowUp = async (
  store: KvStoreLike,
): Promise<TimelineSyncStatusState> => {
  const current = await readTimelineSyncStatus(store);
  if (current.pendingFollowUp) {
    return current;
  }
  const next: TimelineSyncStatusState = {
    ...current,
    pendingFollowUp: true,
  };
  await store.set(TIMELINE_SYNC_STATUS_KV_KEY, next);
  return next;
};

export const checkpointTimelineSyncProgress = async (
  store: KvStoreLike,
  params: {
    runId: string;
    createdDelta?: number;
    dedupedDelta?: number;
    skippedDelta?: number;
    errorDelta?: number;
    enabledStreams?: TimelinePollStreamName[];
    streamUpdates?: Partial<Record<TimelinePollStreamName, TimelineStreamCursorState>>;
    truncatedStream?: TimelinePollStreamName;
    warning?: string | null;
    now?: number;
  },
): Promise<{ updated: boolean; status: TimelineSyncStatusState }> => {
  const now = params.now ?? Date.now();
  const current = await readTimelineSyncStatus(store);
  if (current.runId && current.runId !== params.runId) {
    return { updated: false, status: current };
  }

  const truncatedSet = new Set<TimelinePollStreamName>(current.truncatedStreams);
  if (params.truncatedStream) {
    truncatedSet.add(params.truncatedStream);
  }

  const next: TimelineSyncStatusState = {
    ...current,
    heartbeatAt: now,
    createdCount: current.createdCount + (params.createdDelta ?? 0),
    dedupedCount: current.dedupedCount + (params.dedupedDelta ?? 0),
    skippedCount: current.skippedCount + (params.skippedDelta ?? 0),
    errorCount: current.errorCount + (params.errorDelta ?? 0),
    enabledStreams: params.enabledStreams ?? current.enabledStreams,
    streams: params.streamUpdates
      ? { ...current.streams, ...params.streamUpdates }
      : current.streams,
    truncatedStreams: Array.from(truncatedSet),
    lastWarning:
      params.warning !== undefined ? params.warning : current.lastWarning,
  };
  await store.set(TIMELINE_SYNC_STATUS_KV_KEY, next);
  return { updated: true, status: next };
};

export const finishTimelineSyncLease = async (
  store: KvStoreLike,
  params: {
    runId: string;
    lastError?: string | null;
    lastWarning?: string | null;
    enabledStreams?: TimelinePollStreamName[];
    clearPendingFollowUp?: boolean;
    now?: number;
  },
): Promise<{ status: TimelineSyncStatusState; hadPendingFollowUp: boolean }> => {
  const now = params.now ?? Date.now();
  const current = await readTimelineSyncStatus(store);
  if (current.runId && current.runId !== params.runId) {
    return { status: current, hadPendingFollowUp: false };
  }

  const hadPendingFollowUp = current.pendingFollowUp;
  const next: TimelineSyncStatusState = {
    ...current,
    inProgress: false,
    heartbeatAt: now,
    finishedAt: now,
    lastError: params.lastError ?? null,
    lastWarning:
      params.lastWarning !== undefined ? params.lastWarning : current.lastWarning,
    enabledStreams: params.enabledStreams ?? current.enabledStreams,
    pendingFollowUp: params.clearPendingFollowUp ? false : current.pendingFollowUp,
  };
  await store.set(TIMELINE_SYNC_STATUS_KV_KEY, next);
  return { status: next, hadPendingFollowUp };
};
