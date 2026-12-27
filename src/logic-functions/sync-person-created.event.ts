import {
  defineLogicFunction,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import type { DatabaseEventBatchPayload } from 'twenty-sdk/logic-function';

import { SYNC_PERSON_CREATED_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  handlePeopleUpsertEvents,
  type GenericRecordEventItem,
} from 'src/sync/handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (batch: DatabaseEventBatchPayload) =>
  handlePeopleUpsertEvents(
    (batch?.events ?? []) as GenericRecordEventItem[],
    createSyncRuntimeDeps(),
  );

export default defineLogicFunction({
  universalIdentifier: SYNC_PERSON_CREATED_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-person-created',
  description: 'Syncs newly created People records to Notifuse',
  timeoutSeconds: 60,
  retryLimit: 3,
  handler,
  eventTriggerSettings: {
    on: 'recordEvent',
    objectUniversalIdentifier:
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.person.universalIdentifier,
    action: 'created',
    batchMode: true,
  },
});
