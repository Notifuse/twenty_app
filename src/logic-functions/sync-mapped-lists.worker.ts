import { defineLogicFunction } from 'twenty-sdk/define';

import { SYNC_MAPPED_LISTS_WORKER_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  handleSyncMappedListsWorker,
  type SyncMappedListsWorkerPayload,
} from 'src/sync/list-sync-handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (payload: SyncMappedListsWorkerPayload) =>
  handleSyncMappedListsWorker(payload, createSyncRuntimeDeps());

export default defineLogicFunction({
  universalIdentifier: SYNC_MAPPED_LISTS_WORKER_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-mapped-lists-worker',
  description:
    'Paginated background worker syncing mapped Twenty lists and bulk removals to Notifuse',
  timeoutSeconds: 120,
  retryLimit: 3,
  handler,
});
