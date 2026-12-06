import { describe, expect, it, vi } from 'vitest';

import {
  assertPersonUpdatePermission,
  assertWorkspaceAdmin,
  HttpRouteError,
  resolveAuthorizedPerson,
  toErrorResponse,
} from 'src/auth/authorize';
import { PERSON_OBJECT_UNIVERSAL_IDENTIFIER } from 'src/constants/universal-identifiers';

describe('assertWorkspaceAdmin', () => {
  it('rejects unauthenticated requests with 401', async () => {
    await expect(
      assertWorkspaceAdmin({ userWorkspaceId: null }, { query: vi.fn() }),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('allows APPLICATIONS or WORKSPACE_APPS flag and rejects non-admins with 403', async () => {
    await expect(
      assertWorkspaceAdmin(
        { userWorkspaceId: 'uw-1' },
        {
          query: vi.fn().mockResolvedValue({
            currentUser: { currentUserWorkspace: { permissionFlags: ['APPLICATIONS'] } },
          }),
        },
      ),
    ).resolves.toBeUndefined();

    await expect(
      assertWorkspaceAdmin(
        { userWorkspaceId: 'uw-2' },
        {
          query: vi.fn().mockResolvedValue({
            currentUser: { currentUserWorkspace: { permissionFlags: ['VIEWS'] } },
          }),
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('resolveAuthorizedPerson', () => {
  const validId = '11111111-2222-4333-8444-555555555555';

  it('rejects malformed personId with 400', async () => {
    await expect(
      resolveAuthorizedPerson({ userWorkspaceId: 'uw-1' }, 'not-a-uuid', { query: vi.fn() }),
    ).rejects.toBeInstanceOf(HttpRouteError);
  });

  it('resolves and normalizes primaryEmail server-side', async () => {
    const person = await resolveAuthorizedPerson(
      { userWorkspaceId: 'uw-1' },
      validId,
      {
        query: vi.fn().mockResolvedValue({
          person: {
            id: validId,
            name: { firstName: 'Marie', lastName: 'Laurent' },
            jobTitle: 'CMO',
            emails: { primaryEmail: '  Marie@Acme.FR ' },
          },
        }),
      },
    );

    expect(person).toEqual({
      id: validId,
      firstName: 'Marie',
      lastName: 'Laurent',
      jobTitle: 'CMO',
      email: 'marie@acme.fr',
    });
  });

  it('throws 404 when person is inaccessible', async () => {
    await expect(
      resolveAuthorizedPerson({ userWorkspaceId: 'uw-1' }, validId, {
        query: vi.fn().mockResolvedValue({ person: null }),
      }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe('assertPersonUpdatePermission and toErrorResponse', () => {
  it('allows workspace admins and users with Person update permissions, and rejects read-only viewers with 403', async () => {
    await expect(
      assertPersonUpdatePermission(
        { userWorkspaceId: 'uw-editor' },
        {
          query: vi.fn().mockResolvedValue({
            currentUser: {
              currentUserWorkspace: {
                permissionFlags: [],
                objectRecordsPermissions: [
                  {
                    objectMetadataId: 'obj-person',
                    canUpdateAllRecords: true,
                    rowLevelRecordsPermissions: [],
                  },
                ],
              },
            },
            objects: {
              edges: [
                {
                  node: {
                    id: 'obj-person',
                    universalIdentifier: PERSON_OBJECT_UNIVERSAL_IDENTIFIER,
                  },
                },
              ],
            },
          }),
        },
      ),
    ).resolves.toBeUndefined();

    await expect(
      assertPersonUpdatePermission(
        { userWorkspaceId: 'uw-row-editor' },
        {
          query: vi.fn().mockResolvedValue({
            currentUser: {
              currentUserWorkspace: {
                permissionFlags: [],
                objectRecordsPermissions: [
                  {
                    objectMetadataId: 'obj-person',
                    canUpdateAllRecords: false,
                    rowLevelRecordsPermissions: [{ canUpdateRecords: true }],
                  },
                ],
              },
            },
            objects: {
              edges: [
                {
                  node: {
                    id: 'obj-person',
                    universalIdentifier: PERSON_OBJECT_UNIVERSAL_IDENTIFIER,
                  },
                },
              ],
            },
          }),
        },
      ),
    ).resolves.toBeUndefined();

    await expect(
      assertPersonUpdatePermission(
        { userWorkspaceId: 'uw-viewer' },
        {
          query: vi.fn().mockResolvedValue({
            currentUser: {
              currentUserWorkspace: {
                permissionFlags: [],
                objectRecordsPermissions: [
                  {
                    objectMetadataId: 'obj-person',
                    canUpdateAllRecords: false,
                    rowLevelRecordsPermissions: [{ canUpdateRecords: false }],
                  },
                ],
              },
            },
            objects: {
              edges: [
                {
                  node: {
                    id: 'obj-person',
                    universalIdentifier: PERSON_OBJECT_UNIVERSAL_IDENTIFIER,
                  },
                },
              ],
            },
          }),
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('masks internal Error.message details on unexpected 500 responses', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = toErrorResponse(new Error('Internal GraphQL failure: secret_sql_detail'));
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: 'Unexpected server error' });
      expect(JSON.stringify(res.body)).not.toContain('secret_sql_detail');
    } finally {
      spy.mockRestore();
    }
  });
});
