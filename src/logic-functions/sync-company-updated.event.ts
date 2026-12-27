import {
  defineLogicFunction,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import type { DatabaseEventBatchPayload } from 'twenty-sdk/logic-function';

import { SYNC_COMPANY_UPDATED_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  handleCompanyUpdatedEvents,
  type GenericRecordEventItem,
} from 'src/sync/handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (batch: DatabaseEventBatchPayload) =>
  handleCompanyUpdatedEvents(
    (batch?.events ?? []) as GenericRecordEventItem[],
    createSyncRuntimeDeps(),
  );

export default defineLogicFunction({
  universalIdentifier: SYNC_COMPANY_UPDATED_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-company-updated',
  description:
    'Syncs updated Companies to Notifuse, and mapped Company fields to their People',
  timeoutSeconds: 120,
  retryLimit: 3,
  handler,
  eventTriggerSettings: {
    on: 'recordEvent',
    objectUniversalIdentifier:
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.company.universalIdentifier,
    action: 'updated',
    batchMode: true,
  },
});
