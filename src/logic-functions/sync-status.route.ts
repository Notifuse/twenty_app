import { defineLogicFunction } from 'twenty-sdk/define';
import { kv, type RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertWorkspaceAdmin,
  toErrorResponse,
  type AdminMetadataClientLike,
} from 'src/auth/authorize';
import { SYNC_STATUS_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseClient } from 'src/notifuse/client';
import {
  readBooleanVar,
  readNotifuseConfig,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import {
  getEnabledListRulesForWorkspace,
  parseListMappingJson,
} from 'src/sync/list-mapping-schema';
import {
  isListSyncLeaseActive,
  readListSyncStatus,
} from 'src/sync/list-sync-lock';
import { parseFieldMappingJson } from 'src/sync/mapping-schema';
import { readSyncIssues } from 'src/sync/sync-issues';
import {
  isSyncLeaseActive,
  readSyncStatus,
  type KvStoreLike,
} from 'src/sync/sync-lock';
import { parseTimelineSyncJson } from 'src/sync/timeline-config-schema';
import {
  isTimelineSyncLeaseActive,
  readTimelineSyncStatus,
} from 'src/sync/timeline-sync-lock';

export interface SyncStatusDeps {
  env: Record<string, string | undefined>;
  kv: KvStoreLike;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
  metadataClient?: AdminMetadataClientLike;
  now?: () => number;
}

export const handleSyncStatusRoute = async (
  event: RoutePayload,
  deps: SyncStatusDeps = { env: process.env, kv },
) => {
  try {
    await assertWorkspaceAdmin(event, deps.metadataClient);

    const nowMs = (deps.now ?? Date.now)();
    const configResult = readNotifuseConfig(deps.env);
    const mappingResult = parseFieldMappingJson(deps.env.FIELD_MAPPING_JSON);
    const listMappingResult = parseListMappingJson(deps.env.LIST_MAPPING_JSON);
    const timelineSyncResult = parseTimelineSyncJson(deps.env.TIMELINE_SYNC_JSON);

    const customFieldLabelsPromise = configResult.configured
      ? (deps.createClient
          ? deps.createClient(configResult.config)
          : new NotifuseClient(configResult.config)
        )
          .getCustomFieldLabels()
          .catch(() => ({} as Record<string, string>))
      : Promise.resolve({} as Record<string, string>);

    const [
      syncStatus,
      listSyncStatus,
      timelineSyncStatus,
      customFieldLabels,
      syncIssues,
    ] = await Promise.all([
        readSyncStatus(deps.kv),
        readListSyncStatus(deps.kv),
        readTimelineSyncStatus(deps.kv),
        customFieldLabelsPromise,
        readSyncIssues(deps.kv),
      ]);
    const active = isSyncLeaseActive(syncStatus, nowMs);
    const listSyncActive = isListSyncLeaseActive(listSyncStatus, nowMs);
    const timelineSyncActive = isTimelineSyncLeaseActive(timelineSyncStatus, nowMs);
    const activeListMappingsCount =
      configResult.configured && listMappingResult.ok
        ? getEnabledListRulesForWorkspace(
            listMappingResult.config,
            configResult.config.workspaceId,
          ).length
        : 0;

    const companySyncEnabled = readBooleanVar(deps.env.COMPANY_SYNC_ENABLED);

    return {
      configured: configResult.configured,
      hasApiKey: Boolean(deps.env.NOTIFUSE_API_KEY?.trim()),
      missing: configResult.configured ? [] : configResult.missing,
      invalid: configResult.configured ? null : (configResult.invalid ?? null),
      syncEnabled: readBooleanVar(deps.env.CONTACT_SYNC_ENABLED),
      companySyncEnabled,
      syncDeleteEnabled: readBooleanVar(deps.env.SYNC_DELETE_ENABLED),
      workflowActionsEnabled: readBooleanVar(deps.env.WORKFLOW_ACTIONS_ENABLED),
      mappingValid: mappingResult.ok,
      mappingError: mappingResult.ok ? null : mappingResult.error,
      mapping: mappingResult.ok ? mappingResult.config : null,
      listMappingValid: listMappingResult.ok,
      listMappingError: listMappingResult.ok ? null : listMappingResult.error,
      listMapping: listMappingResult.ok ? listMappingResult.config : null,
      activeListMappingsCount,
      timelineSyncValid: timelineSyncResult.ok,
      timelineSyncError: timelineSyncResult.ok ? null : timelineSyncResult.error,
      timelineSyncConfig: timelineSyncResult.ok ? timelineSyncResult.config : null,
      customFieldLabels,
      // What concerns companies no longer matters once they are not synced.
      syncIssues: companySyncEnabled
        ? syncIssues
        : syncIssues.filter((issue) => issue.kind === 'contact'),
      syncStatus: {
        ...syncStatus,
        inProgress: active,
      },
      listSyncStatus: {
        ...listSyncStatus,
        inProgress: listSyncActive,
      },
      timelineSyncStatus: {
        ...timelineSyncStatus,
        inProgress: timelineSyncActive,
      },
    };
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: SYNC_STATUS_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-status-route',
  description: 'Admin route returning Notifuse configuration health and sync status',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleSyncStatusRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/sync-status',
    httpMethod: 'GET',
    isAuthRequired: true,
  },
});
