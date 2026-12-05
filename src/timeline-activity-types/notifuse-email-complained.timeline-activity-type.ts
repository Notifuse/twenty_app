import { defineTimelineActivityType } from 'twenty-sdk/define';

import {
  TIMELINE_ACTIVITY_DETAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_COMPLAINED_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';

export default defineTimelineActivityType({
  universalIdentifier:
    TIMELINE_ACTIVITY_TYPE_EMAIL_COMPLAINED_UNIVERSAL_IDENTIFIER,
  name: 'notifuseEmailComplained',
  label: 'recorded a Notifuse spam complaint from',
  icon: 'IconAlertTriangle',
  frontComponentUniversalIdentifier:
    TIMELINE_ACTIVITY_DETAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
});
