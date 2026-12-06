import { defineLogicFunction } from 'twenty-sdk/define';
import { kv, type RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertWorkspaceAdmin,
  HttpRouteError,
  toErrorResponse,
  type AdminMetadataClientLike,
} from 'src/auth/authorize';
import { TEST_CONNECTION_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { NotifuseClient } from 'src/notifuse/client';
import {
  collectTwentyApiOrigins,
  readBooleanVar,
  readNotifuseConfig,
  validateNotifuseBaseUrl,
  validateWorkspaceId,
  type NotifuseRuntimeConfig,
} from 'src/notifuse/config';
import { type KvStoreLike } from 'src/sync/sync-lock';

export interface TestConnectionBody {
  apiUrl?: string;
  workspaceId?: string;
  apiKey?: string;
}

const RATE_LIMIT_KEY = 'test-connection-rl';
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_PROBES = 10;

export interface TestConnectionDeps {
  env: Record<string, string | undefined>;
  kv: KvStoreLike;
  metadataClient?: AdminMetadataClientLike;
  createClient?: (config: NotifuseRuntimeConfig) => NotifuseClient;
  now?: () => number;
}

export const handleTestConnectionRoute = async (
  event: RoutePayload,
  deps: TestConnectionDeps = { env: process.env, kv },
) => {
  try {
    await assertWorkspaceAdmin(event, deps.metadataClient);

    const now = (deps.now ?? Date.now)();
    const bucket = (await deps.kv.get<{ timestamps: number[] }>(RATE_LIMIT_KEY)) ?? {
      timestamps: [],
    };
    const recent = bucket.timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
    if (recent.length >= RATE_LIMIT_MAX_PROBES) {
      throw new HttpRouteError(429, 'Too many connection tests. Try again in a minute.');
    }
    await deps.kv.set(RATE_LIMIT_KEY, { timestamps: [...recent, now] });

    const body = (event.body ?? {}) as TestConnectionBody;
    const hasCandidateFields = Boolean(
      body.apiUrl?.trim() || body.workspaceId?.trim() || body.apiKey?.trim(),
    );

    let targetConfig: NotifuseRuntimeConfig;

    if (!hasCandidateFields) {
      const saved = readNotifuseConfig(deps.env);
      if (!saved.configured) {
        throw new HttpRouteError(
          400,
          saved.invalid ?? `Missing configuration: ${saved.missing.join(', ')}`,
        );
      }
      targetConfig = saved.config;
    } else {
      const rawUrl = body.apiUrl?.trim() ?? '';
      const rawWs = body.workspaceId?.trim() ?? '';
      const rawKey = body.apiKey?.trim() ?? '';

      const urlCheck = validateNotifuseBaseUrl(rawUrl, {
        allowLocalHosts: !readBooleanVar(deps.env.NOTIFUSE_DISALLOW_LOCAL_HOSTS),
        forbiddenOrigins: collectTwentyApiOrigins(deps.env),
      });
      if (!urlCheck.ok) {
        throw new HttpRouteError(400, `API URL: ${urlCheck.error}`);
      }
      const wsCheck = validateWorkspaceId(rawWs);
      if (!wsCheck.ok) {
        throw new HttpRouteError(400, `Workspace ID: ${wsCheck.error}`);
      }

      let resolvedKey = rawKey;
      if (!resolvedKey) {
        // Never send the stored secret API key to a different URL!
        const saved = readNotifuseConfig(deps.env);
        if (!saved.configured || saved.config.apiUrl !== urlCheck.url) {
          throw new HttpRouteError(
            400,
            'API Key is required when testing a new or modified Notifuse URL',
          );
        }
        resolvedKey = saved.config.apiKey;
      }

      targetConfig = {
        apiUrl: urlCheck.url,
        consoleUrl: urlCheck.url,
        workspaceId: wsCheck.workspaceId,
        apiKey: resolvedKey,
      };
    }

    const client = deps.createClient
      ? deps.createClient(targetConfig)
      : new NotifuseClient(targetConfig);
    const result = await client.testConnection();

    return {
      ok: true,
      listsCount: result.listsCount,
    };
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: TEST_CONNECTION_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-test-connection-route',
  description: 'Admin route verifying Notifuse API connectivity and credentials',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleTestConnectionRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/test-connection',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
