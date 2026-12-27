import {
  defineLogicFunction,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import type { DatabaseEventBatchPayload } from 'twenty-sdk/logic-function';

import { SYNC_PERSON_UPDATED_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { readBooleanVar } from 'src/notifuse/config';
import {
  handlePeopleUpsertEvents,
  type GenericRecordEventItem,
} from 'src/sync/handlers';
import { handlePeopleUpdatedForMappedLists } from 'src/sync/list-sync-handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (batch: DatabaseEventBatchPayload) => {
  const events = (batch?.events ?? []) as GenericRecordEventItem[];
  const deps = createSyncRuntimeDeps();
  const globalEnabled = readBooleanVar(deps.env.CONTACT_SYNC_ENABLED);

  const globalResult = globalEnabled
    ? await handlePeopleUpsertEvents(events, deps, { filterByUpdatedFields: true })
    : { skipped: 'sync_disabled' };

  const mappedListResult = await handlePeopleUpdatedForMappedLists(events, deps, {
    filterByUpdatedFields: true,
    onlyEmailTransitions: globalEnabled,
  });

  return { globalResult, mappedListResult };
};

export default defineLogicFunction({
  universalIdentifier: SYNC_PERSON_UPDATED_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-person-updated',
  description:
    'Syncs updated People records to Notifuse when mapped fields or emails change',
  timeoutSeconds: 120,
  retryLimit: 3,
  handler,
  eventTriggerSettings: {
    on: 'recordEvent',
    objectUniversalIdentifier:
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.person.universalIdentifier,
    action: 'updated',
    batchMode: true,
  },
});
