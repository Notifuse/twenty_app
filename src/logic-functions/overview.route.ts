import { defineLogicFunction } from 'twenty-sdk/define';
import { kv, type RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertAuthenticatedUser,
  toErrorResponse,
} from 'src/auth/authorize';
import { OVERVIEW_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseApiError, NotifuseClient } from 'src/notifuse/client';
import {
  buildConsoleWorkspaceUrl,
  readBooleanVar,
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import { resolveDefaultBroadcastTemplateId } from 'src/notifuse/template-preview';
import { type NotifuseBroadcastStatus } from 'src/notifuse/types';
import {
  getEnabledListRulesForWorkspace,
  parseListMappingJson,
} from 'src/sync/list-mapping-schema';
import {
  isListSyncLeaseActive,
  readListSyncStatus,
} from 'src/sync/list-sync-lock';
import {
  isSyncLeaseActive,
  readSyncStatus,
  type KvStoreLike,
} from 'src/sync/sync-lock';
import {
  getEnabledTimelineStreams,
  isTimelineConfigBoundToEndpoint,
  parseTimelineSyncJson,
} from 'src/sync/timeline-config-schema';
import {
  isTimelineSyncLeaseActive,
  readTimelineSyncStatus,
} from 'src/sync/timeline-sync-lock';
import { resolvePreviewFrontComponentId } from 'src/sync/twenty-reader';

export const SENT_BROADCAST_STATUSES: NotifuseBroadcastStatus[] = [
  'processed',
  'processing',
  'paused',
  'testing',
  'test_completed',
  'winner_selected',
];

export interface OverviewRouteDeps {
  env: Record<string, string | undefined>;
  kv: KvStoreLike;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
  resolvePreviewFrontComponentId?: () => Promise<string | null>;
  now?: () => number;
}

const computeTrackedRate = (numerator: number, denominator: number): number | null => {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1000) / 10;
};

export const handleOverviewRoute = async (
  event: RoutePayload,
  deps: OverviewRouteDeps = { env: process.env, kv },
) => {
  try {
    assertAuthenticatedUser(event);

    const configResult = readNotifuseConfig(deps.env);
    if (!configResult.configured) {
      return {
        configured: false,
        syncEnabled: readBooleanVar(deps.env.CONTACT_SYNC_ENABLED),
        workflowActionsEnabled: readBooleanVar(deps.env.WORKFLOW_ACTIONS_ENABLED),
        broadcasts: [],
        lists: [],
        transactionalNotifications: [],
      };
    }

    const client = deps.createClient
      ? deps.createClient(configResult.config)
      : new NotifuseClient(configResult.config);

    const resolvePreviewId =
      deps.resolvePreviewFrontComponentId ??
      (() => resolvePreviewFrontComponentId(deps.env));

    const [
      listsRes,
      broadcastsRes,
      transactionalRes,
      syncStatus,
      listSyncStatus,
      timelineSyncStatus,
      previewFrontComponentId,
    ] = await Promise.all([
      client.listLists(true).catch((err) => {
        if (err instanceof NotifuseApiError && err.status === 403) return null;
        throw err;
      }),
      client.listBroadcasts(10, SENT_BROADCAST_STATUSES).catch((err) => {
        if (err instanceof NotifuseApiError && (err.status === 403 || err.status === 404)) {
          return null;
        }
        throw err;
      }),
      typeof client.listTransactional === 'function'
        ? client.listTransactional().catch((err) => {
            if (
              err instanceof NotifuseApiError &&
              (err.status === 403 || err.status === 404)
            ) {
              return null;
            }
            throw err;
          })
        : Promise.resolve([]),
      readSyncStatus(deps.kv),
      readListSyncStatus(deps.kv),
      readTimelineSyncStatus(deps.kv),
      resolvePreviewId().catch(() => null),
    ]);

    const rawBroadcasts = broadcastsRes?.broadcasts ?? [];
    const topForStats = rawBroadcasts.slice(0, 5);

    const statsEntries = await Promise.all(
      topForStats.map(async (bc) => {
        try {
          const stats = await client.getBroadcastStats(bc.id);
          return [bc.id, stats] as const;
        } catch (err) {
          if (
            err instanceof NotifuseApiError &&
            (err.status === 403 || err.status === 404)
          ) {
            return [bc.id, null] as const;
          }
          return [bc.id, null] as const;
        }
      }),
    );

    const statsMap = new Map(statsEntries);

    const broadcasts = rawBroadcasts.map((bc) => {
      const stats = statsMap.get(bc.id) ?? null;
      const isEmailBroadcast =
        !bc.channel_type || bc.channel_type.trim().toLowerCase() === 'email';
      const canPreview =
        isEmailBroadcast && Boolean(resolveDefaultBroadcastTemplateId(bc));
      return {
        id: bc.id,
        name: bc.name,
        status: bc.status,
        sentAt: bc.started_at ?? bc.completed_at ?? bc.created_at,
        sentCount: stats ? stats.total_sent : bc.enqueued_count,
        openRate: stats
          ? computeTrackedRate(stats.total_opened, stats.total_opens_tracked)
          : null,
        clickRate: stats
          ? computeTrackedRate(stats.total_clicked, stats.total_clicks_tracked)
          : null,
        canPreview,
      };
    });

    const lists = (listsRes ?? []).map((list) => ({
      id: list.id,
      name: list.name,
      activeCount: list.active_count ?? 0,
      isPublic: list.is_public,
      isDoubleOptin: list.is_double_optin,
    }));

    // Expose only ID, name (never internal descriptions), and email preview availability.
    const transactionalNotifications = (transactionalRes ?? []).map((notif) => ({
      id: notif.id,
      name: notif.name || notif.id,
      canPreview: Boolean(notif.channels?.email?.template_id?.trim()),
    }));

    const nowMs = (deps.now ?? Date.now)();
    const listMappingRes = parseListMappingJson(deps.env.LIST_MAPPING_JSON);
    const activeListMappingsCount = listMappingRes.ok
      ? getEnabledListRulesForWorkspace(
          listMappingRes.config,
          configResult.config.workspaceId,
        ).length
      : 0;
    const timelineConfigRes = parseTimelineSyncJson(deps.env.TIMELINE_SYNC_JSON);
    const timelineSyncEnabled = Boolean(
      timelineConfigRes.ok &&
        timelineConfigRes.config.enabled &&
        isTimelineConfigBoundToEndpoint(timelineConfigRes.config, {
          apiUrl: configResult.config.apiUrl,
          workspaceId: configResult.config.workspaceId,
        }) &&
        getEnabledTimelineStreams(timelineConfigRes.config).length > 0,
    );
    const timelineSyncInProgress = isTimelineSyncLeaseActive(
      timelineSyncStatus,
      nowMs,
    );
    const latestFinishedAt =
      Math.max(
        syncStatus.finishedAt ?? 0,
        listSyncStatus.finishedAt ?? 0,
        timelineSyncStatus.finishedAt ?? 0,
      ) || null;

    return {
      configured: true,
      workspaceId: configResult.config.workspaceId,
      consoleUrl: buildConsoleWorkspaceUrl(
        configResult.config.consoleUrl,
        configResult.config.workspaceId,
      ),
      consoleBroadcastsUrl: buildConsoleWorkspaceUrl(
        configResult.config.consoleUrl,
        configResult.config.workspaceId,
        'broadcasts',
      ),
      syncEnabled: readBooleanVar(deps.env.CONTACT_SYNC_ENABLED),
      workflowActionsEnabled: readBooleanVar(deps.env.WORKFLOW_ACTIONS_ENABLED),
      activeListMappingsCount,
      timelineSyncEnabled,
      timelineSyncInProgress,
      syncInProgress:
        isSyncLeaseActive(syncStatus, nowMs) ||
        isListSyncLeaseActive(listSyncStatus, nowMs) ||
        timelineSyncInProgress,
      lastSyncedAt: latestFinishedAt,
      listsPermissionDenied: listsRes === null,
      broadcastsPermissionDenied: broadcastsRes === null,
      transactionalPermissionDenied: transactionalRes === null,
      previewFrontComponentId,
      broadcasts,
      lists,
      transactionalNotifications,
    };
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: OVERVIEW_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-overview-route',
  description: 'Reads workspace lists and recent broadcasts from Notifuse for the main page',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleOverviewRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/overview',
    httpMethod: 'GET',
    isAuthRequired: true,
  },
});
