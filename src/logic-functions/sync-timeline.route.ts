import { defineLogicFunction } from 'twenty-sdk/define';
import { Response, type RoutePayload } from 'twenty-sdk/logic-function';

import {
  assertWorkspaceAdmin,
  HttpRouteError,
  toErrorResponse,
  type AdminMetadataClientLike,
} from 'src/auth/authorize';
import { SYNC_TIMELINE_ROUTE_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { type SyncRuntimeDeps } from 'src/sync/handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';
import { triggerTimelineSync } from 'src/sync/timeline-sync-handlers';

export interface SyncTimelineRouteDeps extends SyncRuntimeDeps {
  metadataClient?: AdminMetadataClientLike;
}

export const handleSyncTimelineRoute = async (
  event: RoutePayload,
  deps: SyncTimelineRouteDeps = createSyncRuntimeDeps(),
) => {
  try {
    await assertWorkspaceAdmin(event, deps.metadataClient);

    const body = (event.body ?? {}) as { expectedRevision?: unknown };
    const expectedRevision =
      typeof body.expectedRevision === 'number' &&
      Number.isInteger(body.expectedRevision) &&
      body.expectedRevision >= 1
        ? body.expectedRevision
        : undefined;

    const result = await triggerTimelineSync(deps, {
      trigger: 'manual',
      expectedRevision,
      markFollowUpIfBusy: true,
    });

    if (!result.queued) {
      if (result.reason === 'already_running') {
        return new Response(
          {
            queued: false,
            alreadyRunning: true,
            followUpMarked: Boolean(result.followUpMarked),
          },
          { status: 202 },
        );
      }
      const messageByReason: Record<string, string> = {
        not_configured: 'Notifuse is not configured',
        invalid_config: 'Timeline sync configuration is invalid',
        disabled: 'Timeline sync is currently paused',
        no_categories: 'Enable at least one timeline event category before syncing',
        endpoint_mismatch:
          'Timeline sync configuration does not match the current Notifuse connection. Save settings first.',
      };
      throw new HttpRouteError(
        400,
        messageByReason[result.reason ?? ''] ?? 'Cannot start timeline sync',
      );
    }

    return new Response(
      { queued: true, runId: result.runId ?? null },
      { status: 202 },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
};

export default defineLogicFunction({
  universalIdentifier: SYNC_TIMELINE_ROUTE_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-timeline-route',
  description:
    'Admin route triggering an immediate incremental poll of Notifuse email events into Person timelines',
  timeoutSeconds: 30,
  handler: (event: RoutePayload) => handleSyncTimelineRoute(event),
  httpRouteTriggerSettings: {
    path: '/notifuse/sync-timeline',
    httpMethod: 'POST',
    isAuthRequired: true,
  },
});
