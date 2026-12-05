import { defineTimelineActivityType } from 'twenty-sdk/define';

import {
  TIMELINE_ACTIVITY_DETAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_TYPE_EMAIL_OPENED_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';

export default defineTimelineActivityType({
  universalIdentifier: TIMELINE_ACTIVITY_TYPE_EMAIL_OPENED_UNIVERSAL_IDENTIFIER,
  name: 'notifuseEmailOpened',
  label: 'recorded a Notifuse email open by',
  icon: 'IconMailOpened',
  frontComponentUniversalIdentifier:
    TIMELINE_ACTIVITY_DETAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
});
