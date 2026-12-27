import { defineApplication, FieldType } from 'twenty-sdk/define';

import {
  APP_DESCRIPTION,
  APP_DISPLAY_NAME,
  APPLICATION_UNIVERSAL_IDENTIFIER,
  VAR_API_KEY_UNIVERSAL_IDENTIFIER,
  VAR_API_URL_UNIVERSAL_IDENTIFIER,
  VAR_COMPANY_SYNC_ENABLED_UNIVERSAL_IDENTIFIER,
  VAR_CONSOLE_URL_UNIVERSAL_IDENTIFIER,
  VAR_FIELD_MAPPING_JSON_UNIVERSAL_IDENTIFIER,
  VAR_LIST_MAPPING_JSON_UNIVERSAL_IDENTIFIER,
  VAR_SYNC_DELETE_ENABLED_UNIVERSAL_IDENTIFIER,
  VAR_SYNC_ENABLED_UNIVERSAL_IDENTIFIER,
  VAR_TIMELINE_SYNC_JSON_UNIVERSAL_IDENTIFIER,
  VAR_WORKFLOW_ACTIONS_ENABLED_UNIVERSAL_IDENTIFIER,
  VAR_WORKSPACE_ID_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';

export default defineApplication({
  universalIdentifier: APPLICATION_UNIVERSAL_IDENTIFIER,
  displayName: APP_DISPLAY_NAME,
  description: APP_DESCRIPTION,
  author: 'Notifuse',
  category: 'Marketing',
  logo: 'public/notifuse-logo.svg',
  galleryImages: [
    'public/gallery/01-overview.png',
    'public/gallery/02-person-emailing-preview.png',
    'public/gallery/03-person-timeline.png',
    'public/gallery/04-workflow-actions.png',
    'public/gallery/05-settings.png',
  ],
  websiteUrl: 'https://www.notifuse.com',
  termsUrl: 'https://www.notifuse.com/terms/',
  issueReportUrl: 'https://github.com/Notifuse/twenty_app/issues',
  applicationVariables: {
    NOTIFUSE_API_URL: {
      universalIdentifier: VAR_API_URL_UNIVERSAL_IDENTIFIER,
      label: 'Notifuse API URL',
      description:
        'Base URL of your Notifuse instance, e.g. https://acme.notifuse.cloud (without trailing slash)',
      isRequired: true,
    },
    NOTIFUSE_CONSOLE_URL: {
      universalIdentifier: VAR_CONSOLE_URL_UNIVERSAL_IDENTIFIER,
      label: 'Notifuse console URL (optional)',
      description:
        'Public browser URL of the Notifuse console if it differs from the server API URL',
      isRequired: false,
    },
    NOTIFUSE_WORKSPACE_ID: {
      universalIdentifier: VAR_WORKSPACE_ID_UNIVERSAL_IDENTIFIER,
      label: 'Workspace ID',
      description:
        'Notifuse workspace identifier, shown after /console/workspace/ in the console URL',
      isRequired: true,
    },
    NOTIFUSE_API_KEY: {
      universalIdentifier: VAR_API_KEY_UNIVERSAL_IDENTIFIER,
      label: 'API key',
      description:
        'API key created by the Notifuse workspace owner. Encrypted and never exposed to workspace members.',
      isSecret: true,
      isRequired: true,
    },
    CONTACT_SYNC_ENABLED: {
      universalIdentifier: VAR_SYNC_ENABLED_UNIVERSAL_IDENTIFIER,
      label: 'Contact synchronization',
      description:
        'When enabled, People changes and nightly incremental sweeps sync mapped fields to Notifuse.',
      type: FieldType.BOOLEAN,
      value: false,
    },
    SYNC_DELETE_ENABLED: {
      universalIdentifier: VAR_SYNC_DELETE_ENABLED_UNIVERSAL_IDENTIFIER,
      label: 'Propagate permanent deletions',
      description:
        'When enabled, permanently deleting a Person also deletes the Notifuse contact if its external_id matches.',
      type: FieldType.BOOLEAN,
      value: false,
    },
    COMPANY_SYNC_ENABLED: {
      universalIdentifier: VAR_COMPANY_SYNC_ENABLED_UNIVERSAL_IDENTIFIER,
      label: 'Company synchronization',
      description:
        'When enabled with contact synchronization, Companies sync to Notifuse and contacts are linked to them. Requires Notifuse 46.0 or later.',
      type: FieldType.BOOLEAN,
      value: false,
    },
    FIELD_MAPPING_JSON: {
      universalIdentifier: VAR_FIELD_MAPPING_JSON_UNIVERSAL_IDENTIFIER,
      label: 'Field mapping JSON',
      description:
        'JSON configuration mapping Twenty Person, Company, and Opportunity fields to Notifuse contact fields.',
      type: FieldType.TEXT,
      value: '',
    },
    LIST_MAPPING_JSON: {
      universalIdentifier: VAR_LIST_MAPPING_JSON_UNIVERSAL_IDENTIFIER,
      label: 'List mapping JSON',
      description:
        'JSON configuration mapping Twenty mailing lists (messageList) to Notifuse lists.',
      type: FieldType.TEXT,
      value: '',
    },
    TIMELINE_SYNC_JSON: {
      universalIdentifier: VAR_TIMELINE_SYNC_JSON_UNIVERSAL_IDENTIFIER,
      label: 'Timeline sync JSON',
      description:
        'JSON configuration controlling incremental polling of Notifuse email events into Person timelines.',
      type: FieldType.TEXT,
      value: '',
    },
    WORKFLOW_ACTIONS_ENABLED: {
      universalIdentifier: VAR_WORKFLOW_ACTIONS_ENABLED_UNIVERSAL_IDENTIFIER,
      label: 'Workflow actions enabled',
      description:
        'When enabled, Twenty Workflows can send Notifuse transactional emails, track custom events, and subscribe contacts to unmapped or add-only lists.',
      type: FieldType.BOOLEAN,
      value: false,
    },
  },
});
