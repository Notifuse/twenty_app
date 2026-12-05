import {
  defineLogicFunction,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import type { DatabaseEventBatchPayload } from 'twenty-sdk/logic-function';

import { SYNC_PERSON_RESTORED_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  handlePeopleUpsertEvents,
  type GenericRecordEventItem,
} from 'src/sync/handlers';
import { handlePeopleRestoredForMappedLists } from 'src/sync/list-sync-handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (batch: DatabaseEventBatchPayload) => {
  const events = (batch?.events ?? []) as GenericRecordEventItem[];
  const deps = createSyncRuntimeDeps();
  const globalResult = await handlePeopleUpsertEvents(events, deps);
  const mappedListResult = await handlePeopleRestoredForMappedLists(events, deps);
  return { globalResult, mappedListResult };
};

export default defineLogicFunction({
  universalIdentifier: SYNC_PERSON_RESTORED_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-person-restored',
  description: 'Re-syncs restored People records and their mapped list memberships to Notifuse',
  timeoutSeconds: 120,
  handler,
  eventTriggerSettings: {
    on: 'recordEvent',
    objectUniversalIdentifier:
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.person.universalIdentifier,
    action: 'restored',
    batchMode: true,
  },
});
