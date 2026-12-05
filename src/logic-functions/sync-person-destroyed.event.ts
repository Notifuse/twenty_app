import {
  defineLogicFunction,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import type { DatabaseEventBatchPayload } from 'twenty-sdk/logic-function';

import { SYNC_PERSON_DESTROYED_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  handlePeopleDestroyedEvents,
  type GenericRecordEventItem,
} from 'src/sync/handlers';
import { handlePeopleDestroyedForMappedLists } from 'src/sync/list-sync-handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (batch: DatabaseEventBatchPayload) => {
  const events = (batch?.events ?? []) as GenericRecordEventItem[];
  const deps = createSyncRuntimeDeps();
  const globalResult = await handlePeopleDestroyedEvents(events, deps);
  const mappedListResult = await handlePeopleDestroyedForMappedLists(events, deps);
  return { globalResult, mappedListResult };
};

export default defineLogicFunction({
  universalIdentifier: SYNC_PERSON_DESTROYED_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-person-destroyed',
  description:
    'Deletes Notifuse contacts (if enabled) and cleans up Twenty-managed list subscriptions when People are permanently destroyed',
  timeoutSeconds: 120,
  handler,
  eventTriggerSettings: {
    on: 'recordEvent',
    objectUniversalIdentifier:
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.person.universalIdentifier,
    action: 'destroyed',
    batchMode: true,
  },
});
