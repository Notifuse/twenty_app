import { CoreApiClient } from 'twenty-client-sdk/core';
import { MetadataApiClient } from 'twenty-client-sdk/metadata';
import { describe, expect, it } from 'vitest';

import {
  APPLICATION_UNIVERSAL_IDENTIFIER,
  EMAILING_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  EMAIL_PREVIEW_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  MAIN_PAGE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  REMOVE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  SEND_EMAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  SETTINGS_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  SUBSCRIBE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  TIMELINE_ACTIVITY_DETAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
  WORKFLOW_SEND_TRANSACTIONAL_UNIVERSAL_IDENTIFIER,
  WORKFLOW_SUBSCRIBE_LIST_UNIVERSAL_IDENTIFIER,
  WORKFLOW_TRACK_CUSTOM_EVENT_UNIVERSAL_IDENTIFIER,
} from 'src/constants/universal-identifiers';

describe('App installation and manifest', () => {
  it('registers the app, 8 front components, 10 variables, and 3 workflow actions', async () => {
    const client = new MetadataApiClient();

    const result = await client.query({
      findOneApplication: {
        __args: { universalIdentifier: APPLICATION_UNIVERSAL_IDENTIFIER },
        id: true,
        name: true,
        universalIdentifier: true,
        applicationVariables: {
          key: true,
          value: true,
          isSecret: true,
        },
        frontComponents: {
          id: true,
          name: true,
          universalIdentifier: true,
        },
        logicFunctions: {
          id: true,
          name: true,
          universalIdentifier: true,
          workflowActionTriggerSettings: true,
        },
      },
    });

    const app = result.findOneApplication;
    expect(app).toBeDefined();
    expect(app?.universalIdentifier).toBe(APPLICATION_UNIVERSAL_IDENTIFIER);

    // Verify all 8 front components are registered
    const fcUids = new Set(
      (app?.frontComponents ?? []).map((fc) => fc.universalIdentifier),
    );
    for (const uid of [
      MAIN_PAGE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
      SETTINGS_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
      EMAILING_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
      SUBSCRIBE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
      REMOVE_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
      SEND_EMAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
      TIMELINE_ACTIVITY_DETAIL_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
      EMAIL_PREVIEW_FRONT_COMPONENT_UNIVERSAL_IDENTIFIER,
    ]) {
      expect(fcUids.has(uid)).toBe(true);
    }

    // Verify application variables and safe fail-closed defaults
    const varsByKey = new Map(
      (app?.applicationVariables ?? []).map((v) => [v.key, v]),
    );
    expect(varsByKey.size).toBeGreaterThanOrEqual(10);
    expect(varsByKey.get('NOTIFUSE_API_KEY')?.isSecret).toBe(true);
    expect(String(varsByKey.get('CONTACT_SYNC_ENABLED')?.value)).toBe('false');
    expect(String(varsByKey.get('WORKFLOW_ACTIONS_ENABLED')?.value)).toBe(
      'false',
    );

    // Verify all 3 native workflow actions with schemas
    const wfActions = (app?.logicFunctions ?? []).filter(
      (fn) => fn.workflowActionTriggerSettings != null,
    );
    const wfUids = new Set(wfActions.map((fn) => fn.universalIdentifier));
    for (const uid of [
      WORKFLOW_SEND_TRANSACTIONAL_UNIVERSAL_IDENTIFIER,
      WORKFLOW_TRACK_CUSTOM_EVENT_UNIVERSAL_IDENTIFIER,
      WORKFLOW_SUBSCRIBE_LIST_UNIVERSAL_IDENTIFIER,
    ]) {
      expect(wfUids.has(uid)).toBe(true);
    }
    for (const action of wfActions) {
      const settings = action.workflowActionTriggerSettings as {
        label?: string;
        inputSchema?: Array<{ type?: string; properties?: Record<string, unknown> }>;
        outputSchema?: Array<{ type?: string; properties?: Record<string, unknown> }>;
      };
      expect(settings.label).toBeTruthy();
      expect(settings.inputSchema?.[0]?.type).toBe('object');
      expect(settings.outputSchema?.[0]?.type).toBe('object');
    }
  });
});

describe('CoreApiClient', () => {
  it('should support CRUD on standard objects', async () => {
    const client = new CoreApiClient();

    const created = await client.mutation({
      createNote: {
        __args: { data: { title: 'Integration test note' } },
        id: true,
      },
    });
    const noteId = created.createNote?.id;
    expect(noteId).toBeDefined();
    if (!noteId) return;

    await client.mutation({
      destroyNote: {
        __args: { id: noteId },
        id: true,
      },
    });
  });
});
