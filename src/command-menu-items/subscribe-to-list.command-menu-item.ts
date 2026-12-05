import {
  defineCommandMenuItem,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';

import {
  SUBSCRIBE_COMMAND_UNIVERSAL_IDENTIFIER,
  SUBSCRIBE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';

export default defineCommandMenuItem({
  universalIdentifier: SUBSCRIBE_COMMAND_UNIVERSAL_IDENTIFIER,
  label: 'Subscribe to Notifuse list…',
  shortLabel: 'Subscribe to list',
  availabilityType: 'RECORD_SELECTION',
  availabilityObjectUniversalIdentifier:
    STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.person.universalIdentifier,
  frontComponentUniversalIdentifier:
    SUBSCRIBE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
});
