import { defineLogicFunction } from 'twenty-sdk/define';
import {
  enqueueJobs,
  kv,
  Response,
  type RoutePayload,
} from 'twenty-sdk/logic-function';

import {
  assertWorkspaceAdmin,
  HttpRouteError,
  toErrorResponse,
  type AdminMetadataClientLike,
} from 'src/auth/authorize';
import {
  SYNC_ALL_ROUTE_UNIVERSAL_IDENTIFIER,
  SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';
import { readNotifuseConfig } from 'src/notifuse/config';
import {
  SYNC_WORKER_LIMITER,
  type EnqueueJobsFn,
  type SyncPagePayload,
} from 'src/sync/handlers';
import { parseFieldMappingJson } from 'src/sync/mapping-schema';
import {
  makeSafeJobId,
  startSyncRun,
  type KvStoreLike,
} from 'src/sync/sync-lock';

export interface SyncAllDeps {
  env: Record<string, string | undefined>;
  kv: KvStoreLike;
  enqueueJobs: EnqueueJobsFn;
  metadataClient?: AdminMetadataClientLike;
  now?: () => number;
}

export const handleSyncAllRoute = async (
  event: RoutePayload,
  deps: SyncAllDeps = { env: process.env, kv, enqueueJobs },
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

    const mappingResult = parseFieldMappingJson(deps.env.FIELD_MAPPING_JSON);
    if (!mappingResult.ok) {
      throw new HttpRouteError(400, `Invalid field mapping: ${mappingResult.error}`);
    }

    const now = (deps.now ?? Date.now)();
    const runId = `full_${now}`;
    const acquired = await startSyncRun(deps.kv, {
      runId,
      mode: 'full',
      mappingRevision: mappingResult.config.revision,
      now,
    });

    if (!acquired.started) {
      throw new HttpRouteError(409, 'A synchronization run is already in progress', {
        runId: acquired.status.runId,
      });
    }

    await deps.enqueueJobs({
      logicFunctionUniversalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
      jobs: [
        {
          jobId: makeSafeJobId('sync', runId, 'p0'),
          payload: {
            mode: 'full',
            runId,
            mappingRevision: mappingResult.config.revision,
            pageIndex: 0,
          } satisfies SyncPagePayload,
        },
      ],
      retryLimit: 3,
      limiter: SYNC_WORKER_LIMITER,
    });

    return new Response({ started: true, runId }, { status: 202 });
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: SYNC_ALL_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-all-route',
  description: 'Admin route triggering a full paginated People sync to Notifuse',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleSyncAllRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/sync-all',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
