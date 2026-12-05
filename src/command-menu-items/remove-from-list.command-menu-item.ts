import {
  defineCommandMenuItem,
  STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';

import {
  REMOVE_COMMAND_UNIVERSAL_IDENTIFIER,
  REMOVE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';

export default defineCommandMenuItem({
  universalIdentifier: REMOVE_COMMAND_UNIVERSAL_IDENTIFIER,
  label: 'Remove from Notifuse list…',
  shortLabel: 'Remove from list',
  availabilityType: 'RECORD_SELECTION',
  availabilityObjectUniversalIdentifier:
    STANDARD_OBJECT_UNIVERSAL_IDENTIFIERS.person.universalIdentifier,
  frontComponentUniversalIdentifier:
    REMOVE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
});
