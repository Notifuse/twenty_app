import { defineLogicFunction } from 'twenty-sdk/define';

import { SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  handleSyncPageWorker,
  type SyncPagePayload,
} from 'src/sync/handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (payload: SyncPagePayload) =>
  handleSyncPageWorker(payload, createSyncRuntimeDeps());

export default defineLogicFunction({
  universalIdentifier: SYNC_PAGE_WORKER_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-page-worker',
  description:
    'Paginated background worker syncing People batches to Notifuse',
  timeoutSeconds: 120,
  retryLimit: 3,
  handler,
});
