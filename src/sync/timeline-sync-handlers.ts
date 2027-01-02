import { createHash } from 'node:crypto';
import { RetryableLogicFunctionError } from 'twenty-sdk/logic-function';

import {
  APPLICATION_UNIVERSAL_IDENTIFIER,
  SYNC_TIMELINE_WORKER_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';
import {
  deriveMessageOrigin,
  isContactLeftOut,
  messageSentAt,
  NotifuseApiError,
  NotifuseClient,
} from 'src/notifuse/client';
import {
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import {
  type NotifuseMessagesListQuery,
  type NotifuseRawMessageHistory,
} from 'src/notifuse/types';
import { SYNC_WORKER_LIMITER, type SyncRuntimeDeps } from 'src/sync/handlers';
import { makeSafeJobId } from 'src/sync/sync-lock';
import {
  getEnabledTimelineStreams,
  isTimelineConfigBoundToEndpoint,
  normalizeTimelineConfigApiUrl,
  parseTimelineSyncJson,
  TIMELINE_ACTIVITY_TYPE_UID_BY_EVENT_KIND,
  type TimelineEmailEventKind,
  type TimelinePollStreamName,
} from 'src/sync/timeline-config-schema';
import {
  checkpointTimelineSyncProgress,
  finishTimelineSyncLease,
  isTimelineSyncLeaseActive,
  markTimelineSyncPendingFollowUp,
  readTimelineSyncStatus,
  startTimelineSyncLease,
  type TimelineStreamCursorState,
  type TimelineSyncTrigger,
} from 'src/sync/timeline-sync-lock';
import { type TimelineActivityCreateInput } from 'src/sync/twenty-reader';

export const REDACTED_CONTACT_EMAIL = 'DELETED_EMAIL';
export const TIMELINE_OVERLAP_MS = 5 * 60_000;
export const MAX_CLOCK_SKEW_MS = 15 * 60_000;
export const MAX_PAGES_PER_JOB = 4;
export const MAX_PAGES_PER_STREAM_PER_CYCLE = 50;
export const MAX_TOTAL_DRAIN_PAGES = 500;
export const SOFT_DEADLINE_MS = 75_000;

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;

interface TimelineStreamSpec {
  name: TimelinePollStreamName;
  eventKind: TimelineEmailEventKind;
  createdAfterDays: number;
  initialLookbackMs: number;
  buildFilter: () => Partial<NotifuseMessagesListQuery>;
}

export const TIMELINE_STREAM_SPECS: Record<
  TimelinePollStreamName,
  TimelineStreamSpec
> = {
  bounced: {
    name: 'bounced',
    eventKind: 'bounced',
    createdAfterDays: 90,
    initialLookbackMs: HOUR_MS,
    buildFilter: () => ({ isBounced: true }),
  },
  complained: {
    name: 'complained',
    eventKind: 'complained',
    createdAfterDays: 90,
    initialLookbackMs: HOUR_MS,
    buildFilter: () => ({ isComplained: true }),
  },
  failed: {
    name: 'failed',
    eventKind: 'failed',
    createdAfterDays: 90,
    initialLookbackMs: HOUR_MS,
    buildFilter: () => ({ isFailed: true }),
  },
  unsubscribed: {
    name: 'unsubscribed',
    eventKind: 'unsubscribed',
    createdAfterDays: 30,
    initialLookbackMs: HOUR_MS,
    buildFilter: () => ({ isUnsubscribed: true }),
  },
  transactional: {
    name: 'transactional',
    eventKind: 'sent',
    createdAfterDays: 30,
    initialLookbackMs: HOUR_MS,
    buildFilter: () => ({ origin: 'transactional', isSent: true }),
  },
  automation: {
    name: 'automation',
    eventKind: 'sent',
    createdAfterDays: 30,
    initialLookbackMs: HOUR_MS,
    buildFilter: () => ({ origin: 'automation', isSent: true }),
  },
  broadcast: {
    name: 'broadcast',
    eventKind: 'sent',
    createdAfterDays: 30,
    initialLookbackMs: 0,
    buildFilter: () => ({ origin: 'broadcast', isSent: true }),
  },
  opened: {
    name: 'opened',
    eventKind: 'opened',
    createdAfterDays: 14,
    initialLookbackMs: 0,
    buildFilter: () => ({ isOpened: true }),
  },
  clicked: {
    name: 'clicked',
    eventKind: 'clicked',
    createdAfterDays: 14,
    initialLookbackMs: 0,
    buildFilter: () => ({ isClicked: true }),
  },
};

export interface SyncTimelineWorkerPayload {
  runId: string;
  trigger: TimelineSyncTrigger;
  expectedRevision: number;
  expectedEndpointKeyHash: string;
  streamIndex?: number;
  streamPagesThisCycle?: number;
  continuation?: boolean;
  pageNumber?: number;
}

const makeRunId = (nowMs: number): string =>
  `tl-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const formatError = (err: unknown): string => {
  if (err instanceof NotifuseApiError) {
    return `${err.endpoint} (${err.status}): ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
};

export const computeEndpointKeyHash = (
  apiUrl: string,
  workspaceId: string,
): string =>
  createHash('sha256')
    .update(`${normalizeTimelineConfigApiUrl(apiUrl)}|${workspaceId.trim()}`)
    .digest('hex')
    .slice(0, 16);

const uuidToBytes = (uuid: string): Uint8Array => {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) {
    throw new Error(`Invalid UUID namespace: ${uuid}`);
  }
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
};

const bytesToUuid = (bytes: Uint8Array): string => {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};

/**
 * Deterministic RFC 4122 UUIDv5 (SHA-1) scoped to our application UUID.
 * Guarantees database-level PK uniqueness in Twenty timelineActivities.
 */
export const computeTimelineActivityId = (params: {
  endpointKeyHash: string;
  messageId: string;
  eventKind: TimelineEmailEventKind;
  targetPersonId: string;
}): string => {
  const nsBytes = uuidToBytes(APPLICATION_UNIVERSAL_IDENTIFIER);
  const name = `${params.endpointKeyHash}|${params.messageId}|${params.eventKind}|${params.targetPersonId}`;
  const digest = createHash('sha1')
    .update(nsBytes)
    .update(name, 'utf8')
    .digest();
  const out = new Uint8Array(digest.subarray(0, 16));
  out[6] = (out[6] & 0x0f) | 0x50; // version 5
  out[8] = (out[8] & 0x3f) | 0x80; // RFC 4122 variant
  return bytesToUuid(out);
};

export const extractEventTimestamp = (
  message: NotifuseRawMessageHistory,
  eventKind: TimelineEmailEventKind,
): string | null => {
  let raw: string | null | undefined;
  switch (eventKind) {
    case 'sent':
      raw = messageSentAt(message);
      break;
    case 'bounced':
      raw = message.bounced_at;
      break;
    case 'complained':
      raw = message.complained_at;
      break;
    case 'unsubscribed':
      raw = message.unsubscribed_at;
      break;
    case 'failed':
      raw = message.failed_at;
      break;
    case 'opened':
      raw = message.opened_at;
      break;
    case 'clicked':
      raw = message.clicked_at;
      break;
  }
  if (!raw || typeof raw !== 'string') return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
};

export const validateServerDateHeader = (
  serverDate: string | null,
  nowMs: number,
): { ok: true; iso: string } | { ok: false; warning: string } => {
  if (!serverDate) {
    return {
      ok: false,
      warning:
        'Notifuse response omitted the Date header; watermark held until server clock is available.',
    };
  }
  const serverMs = Date.parse(serverDate);
  if (!Number.isFinite(serverMs)) {
    return {
      ok: false,
      warning:
        'Notifuse returned an unreadable Date header; watermark held for safety.',
    };
  }
  if (Math.abs(serverMs - nowMs) > MAX_CLOCK_SKEW_MS) {
    return {
      ok: false,
      warning:
        'Clock skew between Twenty and Notifuse exceeded 15 minutes; watermark held for safety.',
    };
  }
  return { ok: true, iso: new Date(serverMs).toISOString() };
};

const createClient = (
  config: NotifuseRuntimeConfig,
  deps: SyncRuntimeDeps,
): NotifuseClient =>
  deps.createNotifuseClient
    ? deps.createNotifuseClient(config)
    : new NotifuseClient(config);

const getNowMs = (deps: SyncRuntimeDeps): number => (deps.now ?? Date.now)();

const parsePositiveRevision = (raw: string | undefined): number | null => {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.revision === 'number' &&
      Number.isInteger(parsed.revision) &&
      parsed.revision >= 1
    ) {
      return parsed.revision;
    }
  } catch {
    return null;
  }
  return null;
};

export interface TriggerTimelineSyncResult {
  queued: boolean;
  reason?:
    | 'not_configured'
    | 'invalid_config'
    | 'disabled'
    | 'no_categories'
    | 'endpoint_mismatch'
    | 'already_running';
  followUpMarked?: boolean;
  runId?: string;
}

export const triggerTimelineSync = async (
  deps: SyncRuntimeDeps,
  options: {
    trigger: TimelineSyncTrigger;
    expectedRevision?: number;
    markFollowUpIfBusy?: boolean;
  },
): Promise<TriggerTimelineSyncResult> => {
  const configResult = readNotifuseConfig(deps.env);
  if (!configResult.configured) {
    return { queued: false, reason: 'not_configured' };
  }

  const timelineResult = parseTimelineSyncJson(deps.env.TIMELINE_SYNC_JSON);
  if (!timelineResult.ok) {
    return { queued: false, reason: 'invalid_config' };
  }
  const timelineConfig = timelineResult.config;

  if (!timelineConfig.enabled) {
    return { queued: false, reason: 'disabled' };
  }

  if (
    !isTimelineConfigBoundToEndpoint(timelineConfig, {
      apiUrl: configResult.config.apiUrl,
      workspaceId: configResult.config.workspaceId,
    })
  ) {
    return { queued: false, reason: 'endpoint_mismatch' };
  }

  const enabledStreams = getEnabledTimelineStreams(timelineConfig);
  if (enabledStreams.length === 0) {
    return { queued: false, reason: 'no_categories' };
  }

  const nowMs = getNowMs(deps);
  const currentStatus = await readTimelineSyncStatus(deps.kv);
  if (isTimelineSyncLeaseActive(currentStatus, nowMs)) {
    if (options.markFollowUpIfBusy) {
      await markTimelineSyncPendingFollowUp(deps.kv);
      return { queued: false, reason: 'already_running', followUpMarked: true };
    }
    return { queued: false, reason: 'already_running' };
  }

  const endpointKeyHash = computeEndpointKeyHash(
    configResult.config.apiUrl,
    configResult.config.workspaceId,
  );
  const runId = makeRunId(nowMs);
  const expectedRevision = options.expectedRevision ?? timelineConfig.revision;

  const payload: SyncTimelineWorkerPayload = {
    runId,
    trigger: options.trigger,
    expectedRevision,
    expectedEndpointKeyHash: endpointKeyHash,
    streamIndex: 0,
    streamPagesThisCycle: 0,
    continuation: false,
    pageNumber: 0,
  };

  await deps.enqueueJobs({
    logicFunctionUniversalIdentifier: SYNC_TIMELINE_WORKER_UNIVERSAL_IDENTIFIER,
    limiter: SYNC_WORKER_LIMITER,
    jobs: [
      {
        payload: payload as unknown as Record<string, unknown>,
        jobId: makeSafeJobId('tl', options.trigger, runId),
      },
    ],
  });

  return { queued: true, runId };
};

export const handleSyncTimelineCron = async (
  deps: SyncRuntimeDeps,
): Promise<TriggerTimelineSyncResult> =>
  triggerTimelineSync(deps, {
    trigger: 'cron',
    markFollowUpIfBusy: false,
  });

export const handleSyncTimelineWorker = async (
  payload: SyncTimelineWorkerPayload,
  deps: SyncRuntimeDeps,
) => {
  const invocationStartMs = getNowMs(deps);

  const configResult = readNotifuseConfig(deps.env);
  if (!configResult.configured) {
    if (payload.continuation) {
      await finishTimelineSyncLease(deps.kv, {
        runId: payload.runId,
        lastError: 'Notifuse is not configured',
        now: getNowMs(deps),
      });
    }
    return { skipped: 'not_configured' };
  }

  const rawRevision = parsePositiveRevision(deps.env.TIMELINE_SYNC_JSON);
  if (
    typeof payload.expectedRevision === 'number' &&
    rawRevision !== null &&
    rawRevision < payload.expectedRevision
  ) {
    throw new RetryableLogicFunctionError(
      `Waiting for TIMELINE_SYNC_JSON revision ${payload.expectedRevision} (worker saw ${rawRevision})`,
    );
  }

  const timelineResult = parseTimelineSyncJson(deps.env.TIMELINE_SYNC_JSON);
  if (!timelineResult.ok) {
    if (payload.continuation) {
      await finishTimelineSyncLease(deps.kv, {
        runId: payload.runId,
        lastError: timelineResult.error,
        now: getNowMs(deps),
      });
    }
    return { skipped: 'invalid_config', error: timelineResult.error };
  }
  const timelineConfig = timelineResult.config;

  if (
    typeof payload.expectedRevision === 'number' &&
    timelineConfig.revision > payload.expectedRevision
  ) {
    if (payload.continuation) {
      await finishTimelineSyncLease(deps.kv, {
        runId: payload.runId,
        lastError: null,
        now: getNowMs(deps),
      });
    }
    return { skipped: 'superseded_config_revision' };
  }

  if (!timelineConfig.enabled) {
    if (payload.continuation) {
      await finishTimelineSyncLease(deps.kv, {
        runId: payload.runId,
        lastError: null,
        enabledStreams: [],
        now: getNowMs(deps),
      });
    }
    return { skipped: 'disabled' };
  }

  if (
    !isTimelineConfigBoundToEndpoint(timelineConfig, {
      apiUrl: configResult.config.apiUrl,
      workspaceId: configResult.config.workspaceId,
    })
  ) {
    if (payload.continuation) {
      await finishTimelineSyncLease(deps.kv, {
        runId: payload.runId,
        lastError: 'Timeline sync config does not match current Notifuse endpoint',
        now: getNowMs(deps),
      });
    }
    return { skipped: 'endpoint_mismatch' };
  }

  const endpointKeyHash = computeEndpointKeyHash(
    configResult.config.apiUrl,
    configResult.config.workspaceId,
  );
  if (
    payload.expectedEndpointKeyHash &&
    payload.expectedEndpointKeyHash !== endpointKeyHash
  ) {
    if (payload.continuation) {
      await finishTimelineSyncLease(deps.kv, {
        runId: payload.runId,
        lastError: null,
        now: getNowMs(deps),
      });
    }
    return { skipped: 'endpoint_changed' };
  }

  const enabledStreams = getEnabledTimelineStreams(timelineConfig);
  if (enabledStreams.length === 0) {
    if (payload.continuation) {
      await finishTimelineSyncLease(deps.kv, {
        runId: payload.runId,
        lastError: null,
        enabledStreams: [],
        now: getNowMs(deps),
      });
    }
    return { skipped: 'no_categories' };
  }

  const findPeopleByEmails = deps.reader.findActivePeopleIdsByEmails?.bind(
    deps.reader,
  );
  const resolveTypes = deps.reader.resolveActiveTimelineActivityTypeIds?.bind(
    deps.reader,
  );
  const findExistingIds = deps.reader.findExistingTimelineActivityIds?.bind(
    deps.reader,
  );
  const createBatch = deps.reader.createTimelineActivitiesBatch?.bind(
    deps.reader,
  );
  if (!findPeopleByEmails || !resolveTypes || !findExistingIds || !createBatch) {
    throw new Error('Timeline reader methods are not available');
  }

  // Acquire or verify lease ownership
  let status = await readTimelineSyncStatus(deps.kv);
  if (!payload.continuation) {
    const lease = await startTimelineSyncLease(deps.kv, {
      runId: payload.runId,
      trigger: payload.trigger,
      configRevision: timelineConfig.revision,
      endpointKeyHash,
      now: invocationStartMs,
    });
    if (!lease.started) {
      if (
        payload.trigger === 'send_transactional' ||
        payload.trigger === 'manual'
      ) {
        await markTimelineSyncPendingFollowUp(deps.kv);
      }
      return { skipped: 'already_running' };
    }
    status = lease.status;
  } else if (status.runId !== payload.runId || !status.inProgress) {
    return { skipped: 'lease_lost' };
  }

  const prevEnabledSet = new Set<TimelinePollStreamName>(status.enabledStreams);
  const streamsMap: Partial<
    Record<TimelinePollStreamName, TimelineStreamCursorState>
  > = { ...status.streams };

  // Reconcile stream cursors on first invocation of this run:
  // Any newly enabled or re-enabled stream starts from its fresh initial lookback
  // rather than replaying a weeks-old KV cursor. For zero-lookback streams
  // (broadcast, opened, clicked), honor a recent config.savedAt (within 15 min)
  // so events arriving between clicking Save and the first cron tick are not dropped.
  const resolveInitialStreamIso = (spec: TimelineStreamSpec): string => {
    if (spec.initialLookbackMs > 0) {
      return new Date(invocationStartMs - spec.initialLookbackMs).toISOString();
    }
    if (timelineConfig.savedAt) {
      const savedMs = Date.parse(timelineConfig.savedAt);
      if (
        Number.isFinite(savedMs) &&
        savedMs <= invocationStartMs &&
        invocationStartMs - savedMs <= MAX_CLOCK_SKEW_MS
      ) {
        return new Date(savedMs).toISOString();
      }
    }
    return new Date(invocationStartMs).toISOString();
  };

  if (!payload.continuation) {
    let reconciled = false;
    for (const streamName of enabledStreams) {
      const spec = TIMELINE_STREAM_SPECS[streamName];
      const existing = streamsMap[streamName];
      const isNewlyEnabled = !prevEnabledSet.has(streamName);
      if (!existing || isNewlyEnabled) {
        const initIso = resolveInitialStreamIso(spec);
        streamsMap[streamName] = {
          cursor: initIso,
          activatedAt: initIso,
          pendingDrain: null,
          truncatedAt: null,
        };
        reconciled = true;
      }
    }
    if (
      reconciled ||
      enabledStreams.join(',') !== status.enabledStreams.join(',')
    ) {
      const cp = await checkpointTimelineSyncProgress(deps.kv, {
        runId: payload.runId,
        enabledStreams,
        streamUpdates: streamsMap,
        now: getNowMs(deps),
      });
      if (!cp.updated) return { skipped: 'lease_lost' };
      status = cp.status;
    }
  }

  try {
    const activeTypeIds = await resolveTypes(
      Object.values(TIMELINE_ACTIVITY_TYPE_UID_BY_EVENT_KIND),
    );
    const client = createClient(configResult.config, deps);

    let streamIndex = Math.max(0, payload.streamIndex ?? 0);
    let streamPagesThisCycle = Math.max(0, payload.streamPagesThisCycle ?? 0);
    let pagesThisInvocation = 0;
    let totalCreatedThisJob = 0;
    let totalDedupedThisJob = 0;
    let totalSkippedThisJob = 0;
    let totalErrorsThisJob = 0;
    let warningThisJob: string | null = null;

    while (streamIndex < enabledStreams.length) {
      const streamName = enabledStreams[streamIndex];
      const spec = TIMELINE_STREAM_SPECS[streamName];
      let currentStream: TimelineStreamCursorState = streamsMap[streamName] ?? {
        cursor: new Date(
          invocationStartMs - spec.initialLookbackMs,
        ).toISOString(),
        activatedAt: new Date(
          invocationStartMs - spec.initialLookbackMs,
        ).toISOString(),
        pendingDrain: null,
        truncatedAt: null,
      };

      const targetTypeUid = TIMELINE_ACTIVITY_TYPE_UID_BY_EVENT_KIND[spec.eventKind];
      const targetTypeId = activeTypeIds.get(targetTypeUid);
      if (!targetTypeId) {
        // Admin disabled this timeline activity type in Twenty metadata: skip stream cleanly.
        streamIndex += 1;
        streamPagesThisCycle = 0;
        continue;
      }

      const activeDrain = currentStream.pendingDrain;
      const nowMs = getNowMs(deps);
      const lowerBoundIso =
        activeDrain?.lowerBoundIso ??
        new Date(
          Math.max(0, Date.parse(currentStream.cursor) - TIMELINE_OVERLAP_MS),
        ).toISOString();
      const createdAfterIso =
        activeDrain?.createdAfterIso ??
        new Date(nowMs - spec.createdAfterDays * DAY_MS).toISOString();
      let upperBoundIso: string | undefined = activeDrain?.upperBoundIso;
      let cursor: string | undefined = activeDrain?.nextCursor;
      let totalDrainPages = activeDrain?.pagesScanned ?? 0;

      let streamCompleted = false;
      let hitJobBudget = false;
      let hitCycleBudget = false;

      while (true) {
        if (
          pagesThisInvocation >= MAX_PAGES_PER_JOB ||
          getNowMs(deps) - invocationStartMs >= SOFT_DEADLINE_MS
        ) {
          hitJobBudget = true;
          break;
        }
        if (streamPagesThisCycle >= MAX_PAGES_PER_STREAM_PER_CYCLE) {
          hitCycleBudget = true;
          break;
        }

        const page = await client.listMessagesPage({
          channel: 'email',
          limit: 100,
          ...spec.buildFilter(),
          updatedAfter: lowerBoundIso,
          ...(upperBoundIso ? { updatedBefore: upperBoundIso } : {}),
          createdAfter: createdAfterIso,
          ...(cursor ? { cursor } : {}),
        });

        pagesThisInvocation += 1;
        streamPagesThisCycle += 1;
        totalDrainPages += 1;

        const pageNowMs = getNowMs(deps);
        let serverClockValid = true;
        if (!upperBoundIso) {
          const clockCheck = validateServerDateHeader(page.serverDate, pageNowMs);
          if (clockCheck.ok) {
            upperBoundIso = clockCheck.iso;
          } else {
            serverClockValid = false;
            warningThisJob = clockCheck.warning;
          }
        }

        // Extract candidate events for this page
        const activatedAtMs = Date.parse(currentStream.activatedAt);
        const eligible: Array<{
          message: NotifuseRawMessageHistory;
          email: string;
          happensAt: string;
          origin: ReturnType<typeof deriveMessageOrigin>;
        }> = [];
        let pageSkipped = 0;

        for (const msg of page.messages) {
          if (!msg?.id || !msg.contact_email) {
            pageSkipped += 1;
            continue;
          }
          const rawEmail = msg.contact_email.trim();
          if (!rawEmail || rawEmail.toUpperCase() === REDACTED_CONTACT_EMAIL) {
            pageSkipped += 1;
            continue;
          }
          const origin = deriveMessageOrigin(msg);
          if (origin === 'other') {
            pageSkipped += 1;
            continue;
          }
          // Without the contact, what happened to the email happened to its copies.
          if (isContactLeftOut(msg) || (spec.eventKind === 'sent' && msg.failed_at)) {
            pageSkipped += 1;
            continue;
          }
          const happensAt = extractEventTimestamp(msg, spec.eventKind);
          if (!happensAt) {
            pageSkipped += 1;
            continue;
          }
          if (
            Number.isFinite(activatedAtMs) &&
            Date.parse(happensAt) < activatedAtMs
          ) {
            pageSkipped += 1;
            continue;
          }
          eligible.push({
            message: msg,
            email: rawEmail.toLowerCase(),
            happensAt,
            origin,
          });
        }

        let pageCreated = 0;
        let pageDeduped = 0;
        let pageErrors = 0;

        if (eligible.length > 0) {
          const uniqueEmails = Array.from(new Set(eligible.map((e) => e.email)));
          const peopleByEmail = await findPeopleByEmails(uniqueEmails);

          const candidateById = new Map<string, TimelineActivityCreateInput>();
          for (const item of eligible) {
            const personIds = peopleByEmail.get(item.email) ?? [];
            if (personIds.length === 0) {
              pageSkipped += 1;
              continue;
            }
            for (const personId of personIds) {
              const id = computeTimelineActivityId({
                endpointKeyHash,
                messageId: item.message.id,
                eventKind: spec.eventKind,
                targetPersonId: personId,
              });
              if (!candidateById.has(id)) {
                candidateById.set(id, {
                  id,
                  timelineActivityTypeId: targetTypeId,
                  targetPersonId: personId,
                  happensAt: item.happensAt,
                  properties: {
                    endpointKeyHash,
                    messageId: item.message.id,
                    eventKind: spec.eventKind,
                    origin: item.origin,
                  },
                });
              }
            }
          }

          if (candidateById.size > 0) {
            const candidateList = Array.from(candidateById.values());
            const existingIds = await findExistingIds(
              candidateList.map((c) => c.id),
            );
            const toCreate = candidateList.filter((c) => !existingIds.has(c.id));
            pageDeduped += candidateList.length - toCreate.length;

            if (toCreate.length > 0) {
              const writeResult = await createBatch(toCreate);
              pageCreated += writeResult.createdIds.length;
              pageDeduped += writeResult.alreadyExistingIds.length;
              pageErrors += writeResult.failedIds.length;
            }
          }
        }

        totalCreatedThisJob += pageCreated;
        totalDedupedThisJob += pageDeduped;
        totalSkippedThisJob += pageSkipped;
        totalErrorsThisJob += pageErrors;

        // Determine pagination progression and checkpoint AFTER writes succeeded.
        const repeatingCursor = Boolean(
          page.hasMore && page.nextCursor && page.nextCursor === cursor,
        );
        const missingCursor = Boolean(page.hasMore && !page.nextCursor);
        const hitAbsoluteDrainCap =
          page.hasMore && totalDrainPages >= MAX_TOTAL_DRAIN_PAGES;

        let nextStreamState: TimelineStreamCursorState;
        let truncatedThisStream: TimelinePollStreamName | undefined;

        if (repeatingCursor || missingCursor) {
          warningThisJob = `Aborted ${streamName} pagination because Notifuse returned an invalid cursor.`;
          nextStreamState = {
            ...currentStream,
            pendingDrain: null,
          };
          streamCompleted = true;
        } else if (hitAbsoluteDrainCap) {
          warningThisJob = `Stream "${streamName}" reached the ${MAX_TOTAL_DRAIN_PAGES}-page safety cap and advanced its watermark.`;
          truncatedThisStream = streamName;
          nextStreamState = {
            ...currentStream,
            cursor:
              serverClockValid && upperBoundIso
                ? upperBoundIso
                : currentStream.cursor,
            pendingDrain: null,
            truncatedAt: new Date(pageNowMs).toISOString(),
          };
          streamCompleted = true;
        } else if (!page.hasMore) {
          nextStreamState = {
            ...currentStream,
            cursor:
              serverClockValid && upperBoundIso
                ? upperBoundIso
                : currentStream.cursor,
            pendingDrain: null,
            truncatedAt: null,
          };
          streamCompleted = true;
        } else {
          // More pages remain: save pendingDrain checkpoint so continuation or
          // next cron cycle resumes directly from page.nextCursor.
          const drainUpper = upperBoundIso ?? new Date(pageNowMs).toISOString();
          nextStreamState = {
            ...currentStream,
            pendingDrain: {
              lowerBoundIso,
              upperBoundIso: drainUpper,
              createdAfterIso,
              nextCursor: page.nextCursor as string,
              pagesScanned: totalDrainPages,
            },
          };
          cursor = page.nextCursor as string;
        }

        currentStream = nextStreamState;
        streamsMap[streamName] = nextStreamState;
        const cp = await checkpointTimelineSyncProgress(deps.kv, {
          runId: payload.runId,
          createdDelta: pageCreated,
          dedupedDelta: pageDeduped,
          skippedDelta: pageSkipped,
          errorDelta: pageErrors,
          streamUpdates: { [streamName]: nextStreamState },
          truncatedStream: truncatedThisStream,
          warning: warningThisJob ?? undefined,
          now: getNowMs(deps),
        });
        if (!cp.updated) {
          return { skipped: 'lease_lost' };
        }

        if (streamCompleted) {
          break;
        }
      }

      if (hitJobBudget && !streamCompleted) {
        // Chain next worker job on the same stream & cycle
        const nextPayload: SyncTimelineWorkerPayload = {
          runId: payload.runId,
          trigger: payload.trigger,
          expectedRevision: timelineConfig.revision,
          expectedEndpointKeyHash: endpointKeyHash,
          streamIndex,
          streamPagesThisCycle,
          continuation: true,
          pageNumber: (payload.pageNumber ?? 0) + 1,
        };
        await deps.enqueueJobs({
          logicFunctionUniversalIdentifier:
            SYNC_TIMELINE_WORKER_UNIVERSAL_IDENTIFIER,
          limiter: SYNC_WORKER_LIMITER,
          jobs: [
            {
              payload: nextPayload as unknown as Record<string, unknown>,
              jobId: makeSafeJobId(
                'tl',
                payload.runId,
                streamIndex,
                nextPayload.pageNumber ?? 0,
              ),
            },
          ],
        });
        return {
          continued: true,
          stream: streamName,
          created: totalCreatedThisJob,
          deduped: totalDedupedThisJob,
          skipped: totalSkippedThisJob,
          errors: totalErrorsThisJob,
        };
      }

      if (hitCycleBudget && !streamCompleted) {
        // Fair round-robin: keep pendingDrain persisted for the next cron cycle
        // and move on to the remaining streams so alerts are never starved.
        warningThisJob =
          warningThisJob ??
          `Stream "${streamName}" deferred remaining pages to the next cycle after ${MAX_PAGES_PER_STREAM_PER_CYCLE} pages.`;
        await checkpointTimelineSyncProgress(deps.kv, {
          runId: payload.runId,
          truncatedStream: streamName,
          warning: warningThisJob,
          now: getNowMs(deps),
        });
      }

      streamIndex += 1;
      streamPagesThisCycle = 0;
    }

    const { hadPendingFollowUp } = await finishTimelineSyncLease(deps.kv, {
      runId: payload.runId,
      lastError: null,
      lastWarning: warningThisJob,
      enabledStreams,
      clearPendingFollowUp: true,
      now: getNowMs(deps),
    });

    if (hadPendingFollowUp && payload.trigger !== 'followup') {
      try {
        await triggerTimelineSync(deps, {
          trigger: 'followup',
          expectedRevision: timelineConfig.revision,
          markFollowUpIfBusy: false,
        });
      } catch {
        // Best-effort follow-up; next cron cycle will still pick up any updates.
      }
    }

    return {
      completed: true,
      created: totalCreatedThisJob,
      deduped: totalDedupedThisJob,
      skipped: totalSkippedThisJob,
      errors: totalErrorsThisJob,
      followUpEnqueued: hadPendingFollowUp && payload.trigger !== 'followup',
    };
  } catch (err) {
    if (err instanceof RetryableLogicFunctionError) {
      throw err;
    }
    const msg = formatError(err);
    await finishTimelineSyncLease(deps.kv, {
      runId: payload.runId,
      lastError: msg,
      clearPendingFollowUp: false,
      now: getNowMs(deps),
    });
    throw err;
  }
};
