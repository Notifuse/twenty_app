import { defineLogicFunction } from 'twenty-sdk/define';

import { SYNC_TIMELINE_WORKER_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';
import {
  handleSyncTimelineWorker,
  type SyncTimelineWorkerPayload,
} from 'src/sync/timeline-sync-handlers';

const handler = async (payload: SyncTimelineWorkerPayload) =>
  handleSyncTimelineWorker(payload, createSyncRuntimeDeps());

export default defineLogicFunction({
  universalIdentifier: SYNC_TIMELINE_WORKER_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-timeline-worker',
  description:
    'Paginated background worker polling Notifuse message history streams into Twenty Person timelines',
  timeoutSeconds: 120,
  retryLimit: 3,
  handler,
});
