import { CoreApiClient } from 'twenty-client-sdk/core';
import { MetadataApiClient } from 'twenty-client-sdk/metadata';
import { Response, type RoutePayload } from 'twenty-sdk/logic-function';

import { NotifuseApiError } from 'src/notifuse/client';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class HttpRouteError extends Error {
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HttpRouteError';
    this.status = status;
    this.details = details;
  }
}

export interface AuthorizedPerson {
  id: string;
  firstName: string;
  lastName: string;
  jobTitle: string;
  email: string | null;
}

export interface AdminMetadataClientLike {
  query: (selection: {
    currentUser: {
      currentUserWorkspace: {
        permissionFlags: true;
      };
    };
  }) => Promise<{
    currentUser?: {
      currentUserWorkspace?: {
        permissionFlags?: string[] | null;
      } | null;
    } | null;
  }>;
}

export interface PersonCoreClientLike {
  query: (selection: {
    person: {
      __args: { filter: { id: { eq: string } } };
      id: true;
      name: { firstName: true; lastName: true };
      jobTitle: true;
      emails: { primaryEmail: true };
    };
  }) => Promise<{
    person?: {
      id: string;
      name?: { firstName?: string | null; lastName?: string | null } | null;
      jobTitle?: string | null;
      emails?: { primaryEmail?: string | null } | null;
    } | null;
  }>;
}

export const assertAuthenticatedUser = (event: Pick<RoutePayload, 'userWorkspaceId'>): void => {
  if (!event.userWorkspaceId) {
    throw new HttpRouteError(401, 'Authentication required');
  }
};

export const assertWorkspaceAdmin = async (
  event: Pick<RoutePayload, 'userWorkspaceId'>,
  metadataClient: AdminMetadataClientLike = new MetadataApiClient() as unknown as AdminMetadataClientLike,
): Promise<void> => {
  assertAuthenticatedUser(event);

  let flags: string[] = [];
  try {
    const result = await metadataClient.query({
      currentUser: {
        currentUserWorkspace: {
          permissionFlags: true,
        },
      },
    });
    flags = result.currentUser?.currentUserWorkspace?.permissionFlags ?? [];
  } catch {
    throw new HttpRouteError(403, 'Workspace app administration permission required');
  }

  const allowed = flags.some(
    (flag) => flag === 'APPLICATIONS' || flag === 'WORKSPACE_APPS',
  );
  if (!allowed) {
    throw new HttpRouteError(403, 'Workspace app administration permission required');
  }
};

export const resolveAuthorizedPerson = async (
  event: Pick<RoutePayload, 'userWorkspaceId'>,
  personId: unknown,
  coreClient: PersonCoreClientLike = new CoreApiClient() as unknown as PersonCoreClientLike,
): Promise<AuthorizedPerson> => {
  assertAuthenticatedUser(event);

  if (typeof personId !== 'string' || !UUID_REGEX.test(personId.trim())) {
    throw new HttpRouteError(400, 'A valid personId is required');
  }

  const normalizedId = personId.trim();
  const { person } = await coreClient.query({
    person: {
      __args: { filter: { id: { eq: normalizedId } } },
      id: true,
      name: { firstName: true, lastName: true },
      jobTitle: true,
      emails: { primaryEmail: true },
    },
  });

  if (!person) {
    throw new HttpRouteError(404, 'Person not found or not accessible');
  }

  const rawEmail = person.emails?.primaryEmail?.trim().toLowerCase() ?? '';
  return {
    id: person.id,
    firstName: person.name?.firstName?.trim() ?? '',
    lastName: person.name?.lastName?.trim() ?? '',
    jobTitle: person.jobTitle?.trim() ?? '',
    email: rawEmail || null,
  };
};

export const toErrorResponse = (err: unknown): Response => {
  if (err instanceof HttpRouteError) {
    return new Response(
      { error: err.message, ...(err.details ?? {}) },
      { status: err.status },
    );
  }
  if (err instanceof NotifuseApiError) {
    const status =
      err.status >= 400 && err.status < 500
        ? err.status
        : 502;
    return new Response(
      {
        error: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.resource ? { resource: err.resource } : {}),
        ...(err.permission ? { permission: err.permission } : {}),
        ...(err.feature ? { feature: err.feature } : {}),
        ...(err.requiredTier ? { requiredTier: err.requiredTier } : {}),
      },
      { status },
    );
  }
  const message =
    err instanceof Error ? err.message : 'Unexpected server error';
  return new Response({ error: message }, { status: 500 });
};
