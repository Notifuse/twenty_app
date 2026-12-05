import {
  defineLogicFunction,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';
import type { DatabaseEventBatchPayload } from 'twenty-sdk/logic-function';

import { SYNC_OPPORTUNITY_EVENT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  handleOpportunityEvents,
  type GenericRecordEventItem,
} from 'src/sync/handlers';
import { createSyncRuntimeDeps } from 'src/sync/runtime';

const handler = async (batch: DatabaseEventBatchPayload) =>
  handleOpportunityEvents(
    (batch?.events ?? []) as GenericRecordEventItem[],
    createSyncRuntimeDeps(),
  );

export default defineLogicFunction({
  universalIdentifier: SYNC_OPPORTUNITY_EVENT_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-sync-opportunity',
  description:
    'Recomputes Opportunity aggregates for linked People in Notifuse',
  timeoutSeconds: 60,
  handler,
  eventTriggerSettings: {
    on: 'recordEvent',
    objectUniversalIdentifier:
      STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.opportunity.universalIdentifier,
    action: '*',
    batchMode: true,
  },
});
