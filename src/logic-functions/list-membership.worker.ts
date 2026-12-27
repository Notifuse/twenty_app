import { defineLogicFunction } from 'twenty-sdk/define';
import { enqueueJobs, kv } from 'twenty-sdk/logic-function';

import { LIST_MEMBERSHIP_WORKER_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import {
  createDelegatedPeopleQuery,
  createDelegatedReader,
  handleListMembershipWorker,
  type ListMembershipWorkerPayload,
} from 'src/logic-functions/list-membership.handler';

const handler = async (payload: ListMembershipWorkerPayload) =>
  handleListMembershipWorker(payload, {
    env: process.env,
    querySelectedPeople: createDelegatedPeopleQuery(),
    reader: createDelegatedReader(),
    enqueueJobs,
    kv,
  });

export default defineLogicFunction({
  universalIdentifier: LIST_MEMBERSHIP_WORKER_UNIVERSAL_IDENTIFIER,
  name: 'notifuse-list-membership-worker',
  description:
    'Paginated background worker for bulk subscribe/remove operations across filtered views',
  timeoutSeconds: 120,
  retryLimit: 3,
  handler,
});
