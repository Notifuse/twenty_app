import { enqueueJobs, kv } from 'twenty-sdk/logic-function';

import { type SyncRuntimeDeps } from 'src/sync/handlers';
import { DefaultTwentySyncReader } from 'src/sync/twenty-reader';

export const createSyncRuntimeDeps = (): SyncRuntimeDeps => ({
  env: process.env,
  reader: new DefaultTwentySyncReader(),
  kv,
  enqueueJobs,
});
