import { describe, expect, it, vi } from 'vitest';

import {
  assertWorkspaceAdmin,
  HttpRouteError,
  resolveAuthorizedPerson,
} from 'src/auth/authorize';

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
