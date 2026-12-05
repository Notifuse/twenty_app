import { defineLogicFunction } from 'twenty-sdk/define';
import { Response, type RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertWorkspaceAdmin,
  HttpRouteError,
  toErrorResponse,
  type AdminMetadataClientLike,
} from 'src/auth/authorize';
import { SYNC_MAPPED_LISTS_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { readNotifuseConfig } from 'src/notifuse/config';
import { type SyncRuntimeDeps } from 'src/sync/handlers';
import {
  getEnabledListRulesForWorkspace,
  parseListMappingJson,
} from 'src/sync/list-mapping-schema';
import { startMappedListsSyncRun } from 'src/sync/list-sync-handlers';
import { parseFieldMappingJson } from 'src/sync/mapping-schema';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

export interface SyncMappedListsRouteDeps extends SyncRuntimeDeps {
  metadataClient?: AdminMetadataClientLike;
}

export const handleSyncMappedListsRoute = async (
  event: RoutePayload,
  deps: SyncMappedListsRouteDeps = createSyncRuntimeDeps(),
) => {
  try {
    await assertWorkspaceAdmin(event, deps.metadataClient);

    const configResult = readNotifuseConfig(deps.env);
    if (!configResult.configured) {
      throw new HttpRouteError(
        400,
        configResult.invalid ??
          `Notifuse is not configured (${configResult.missing.join(', ')})`,
      );
    }

    const fieldMappingResult = parseFieldMappingJson(deps.env.FIELD_MAPPING_JSON);
    if (!fieldMappingResult.ok) {
      throw new HttpRouteError(
        400,
        `Invalid field mapping: ${fieldMappingResult.error}`,
      );
    }

    const listMappingResult = parseListMappingJson(deps.env.LIST_MAPPING_JSON);
    if (!listMappingResult.ok) {
      throw new HttpRouteError(
        400,
        `Invalid list mapping: ${listMappingResult.error}`,
      );
    }

    const enabledRules = getEnabledListRulesForWorkspace(
      listMappingResult.config,
      configResult.config.workspaceId,
    );
    if (enabledRules.length === 0) {
      throw new HttpRouteError(400, 'No enabled Twenty list mappings to synchronize');
    }

    const res = await startMappedListsSyncRun(deps, 'full');
    if (!res.started) {
      if (res.reason === 'list_sync_already_in_progress') {
        throw new HttpRouteError(
          409,
          'A mapped list synchronization run is already in progress',
          { runId: res.runId ?? null },
        );
      }
      throw new HttpRouteError(400, `Cannot start mapped list sync (${res.reason})`);
    }

    return new Response({ started: true, runId: res.runId }, { status: 202 });
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: SYNC_MAPPED_LISTS_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-mapped-lists-route',
  description:
    'Admin route triggering a full additive sync of all enabled Twenty-to-Notifuse list mappings',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleSyncMappedListsRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/sync-mapped-lists',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
