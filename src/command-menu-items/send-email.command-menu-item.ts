import {
  defineCommandMenuItem,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';

import {
  SEND_EMAIL_COMMAND_UNIVERSAL_IDENTIFIER,
  SEND_EMAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';

export default defineCommandMenuItem({
  universalIdentifier: SEND_EMAIL_COMMAND_UNIVERSAL_IDENTIFIER,
  label: 'Send Notifuse email…',
  shortLabel: 'Send Notifuse email',
  icon: 'IconSend',
  isPinned: true,
  availabilityType: 'RECORD_SELECTION',
  availabilityObjectUniversalIdentifier:
    STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.person.universalIdentifier,
  frontComponentUniversalIdentifier:
    SEND_EMAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
});
