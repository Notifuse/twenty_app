import { defineHealthCheck } from 'twenty-sdk/define';

import { HEALTH_CHECK_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';
import { readNotifuseConfig } from 'src/notifuse/config';

export default defineHealthCheck({
  universalIdentifier: HEALTH_CHECK_UNIVERSAL_IDENTIFIER,
  name: 'health-check',
  handler: async () => {
    const configResult = readNotifuseConfig();
    if (!configResult.configured && configResult.invalid) {
      return {
        status: 'WARNING',
        title: 'Invalid Notifuse configuration',
        description: configResult.invalid,
      };
    }
    return { status: 'OK' };
  },
});
