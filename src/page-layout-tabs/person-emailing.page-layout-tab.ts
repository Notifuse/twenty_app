import {
  definePageLayoutTab,
  PageLayoutTabLayoutMode,
  PageLayoutWidgetVerticalListHeightBehavior,
  STANDARD_PAGE_LAYOUT_UNIVERSAL_IDENTIFIERS,
} from 'twenty-sdk/define';

import {
  EMAILING_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  EMAILING_TAB_UNIVERSAL_IDENTIFIER,
  EMAILING_WIDGET_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';

// Adds an "Emailing" tab to the standard Person record page.
export default definePageLayoutTab({
  universalIdentifier: EMAILING_TAB_UNIVERSAL_IDENTIFIER,
  pageLayoutUniversalIdentifier:
    STANDARD_PAGE_LAYOUT_UNIVERSAL_IDENTIFIERS.personRecordPage
      .universalIdentifier,
  title: 'Emailing',
  position: 250,
  icon: 'IconMail',
  layoutMode: PageLayoutTabLayoutMode.VERTICAL_LIST,
  widgets: [
    {
      universalIdentifier: EMAILING_WIDGET_UNIVERSAL_IDENTIFIER,
      title: 'Notifuse',
      type: 'FRONT_COMPONENT',
      heightBehavior: PageLayoutWidgetVerticalListHeightBehavior.FIT_CONTENT,
      configuration: {
        configurationType: 'FRONT_COMPONENT',
        frontComponentUniversalIdentifier:
          EMAILING_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
      },
    },
  ],
});
