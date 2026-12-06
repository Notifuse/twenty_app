export interface NotifuseRuntimeConfig {
  apiUrl: string;
  consoleUrl: string;
  workspaceId: string;
  apiKey: string;
}

export type NotifuseConfigResult =
  | { configured: true; config: NotifuseRuntimeConfig }
  | { configured: false; missing: string[]; invalid?: string };

const ALLOWED_LOCAL_HTTP_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  'host.docker.internal',
]);

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  '169.254.169.254',
  'fd00:ec2::254',
  '[fd00:ec2::254]',
]);

export const readBooleanVar = (value: string | undefined): boolean =>
  typeof value === 'string' && value.trim().toLowerCase() === 'true';

const isLinkLocalOrMetadataHost = (rawHost: string): boolean => {
  const host = rawHost.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return true;
  }
  if (host.startsWith('169.254.')) {
    return true;
  }
  const bareIpv6 = host.replace(/^\[|\]$/g, '');
  if (
    bareIpv6.startsWith('fe80:') ||
    bareIpv6.startsWith('fe9') ||
    bareIpv6.startsWith('fea') ||
    bareIpv6.startsWith('feb') ||
    bareIpv6 === 'fd00:ec2::254'
  ) {
    return true;
  }
  return false;
};

export const validateNotifuseBaseUrl = (
  rawUrl: string,
): { ok: true; url: string } | { ok: false; error: string } => {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: 'URL is required' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URL must not contain credentials' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'URL must not contain query parameters or fragments' };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (isLinkLocalOrMetadataHost(hostname)) {
    return { ok: false, error: 'Metadata and link-local addresses are not allowed' };
  }

  if (parsed.protocol === 'https:') {
    // Allowed for any non-blocked host.
  } else if (parsed.protocol === 'http:') {
    if (!ALLOWED_LOCAL_HTTP_HOSTS.has(hostname)) {
      return {
        ok: false,
        error: 'HTTPS is required (HTTP is only allowed for localhost or host.docker.internal)',
      };
    }
  } else {
    return { ok: false, error: 'URL protocol must be https://' };
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${parsed.origin}${normalizedPath}` };
};

export const validateWorkspaceId = (
  rawWorkspaceId: string,
): { ok: true; workspaceId: string } | { ok: false; error: string } => {
  const trimmed = rawWorkspaceId.trim();
  if (!trimmed) {
    return { ok: false, error: 'Workspace ID is required' };
  }
  if (trimmed.length > 20 || !/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return {
      ok: false,
      error: 'Workspace ID must be 1 to 20 alphanumeric, dash, or underscore characters',
    };
  }
  return { ok: true, workspaceId: trimmed };
};

export const readNotifuseConfig = (
  env: Record<string, string | undefined> = process.env,
): NotifuseConfigResult => {
  const rawApiUrl = env.NOTIFUSE_API_URL?.trim() ?? '';
  const rawWorkspaceId = env.NOTIFUSE_WORKSPACE_ID?.trim() ?? '';
  const rawApiKey = env.NOTIFUSE_API_KEY?.trim() ?? '';
  const rawConsoleUrl = env.NOTIFUSE_CONSOLE_URL?.trim() ?? '';

  const missing: string[] = [];
  if (!rawApiUrl) missing.push('NOTIFUSE_API_URL');
  if (!rawWorkspaceId) missing.push('NOTIFUSE_WORKSPACE_ID');
  if (!rawApiKey) missing.push('NOTIFUSE_API_KEY');
  if (missing.length > 0) {
    return { configured: false, missing };
  }

  const apiUrlResult = validateNotifuseBaseUrl(rawApiUrl);
  if (!apiUrlResult.ok) {
    return { configured: false, missing: [], invalid: `NOTIFUSE_API_URL: ${apiUrlResult.error}` };
  }

  const wsResult = validateWorkspaceId(rawWorkspaceId);
  if (!wsResult.ok) {
    return { configured: false, missing: [], invalid: `NOTIFUSE_WORKSPACE_ID: ${wsResult.error}` };
  }

  let consoleUrl = apiUrlResult.url;
  if (rawConsoleUrl) {
    const consoleUrlResult = validateNotifuseBaseUrl(rawConsoleUrl);
    if (!consoleUrlResult.ok) {
      return {
        configured: false,
        missing: [],
        invalid: `NOTIFUSE_CONSOLE_URL: ${consoleUrlResult.error}`,
      };
    }
    consoleUrl = consoleUrlResult.url;
  }

  return {
    configured: true,
    config: {
      apiUrl: apiUrlResult.url,
      consoleUrl,
      workspaceId: wsResult.workspaceId,
      apiKey: rawApiKey,
    },
  };
};

export const buildConsoleContactUrl = (
  consoleUrl: string,
  workspaceId: string,
  email: string,
): string =>
  `${consoleUrl}/console/workspace/${encodeURIComponent(workspaceId)}/contacts?contact=${encodeURIComponent(email)}`;

export const buildConsoleWorkspaceUrl = (
  consoleUrl: string,
  workspaceId: string,
  section?: string,
): string =>
  `${consoleUrl}/console/workspace/${encodeURIComponent(workspaceId)}${section ? `/${section}` : ''}`;

export const buildConsoleBroadcastUrl = (
  consoleUrl: string,
  workspaceId: string,
  broadcastId: string,
): string =>
  `${consoleUrl}/console/workspace/${encodeURIComponent(workspaceId)}/broadcasts?broadcast=${encodeURIComponent(broadcastId)}`;

export const buildConsoleTransactionalUrl = (
  consoleUrl: string,
  workspaceId: string,
  notificationId: string,
): string =>
  `${consoleUrl}/console/workspace/${encodeURIComponent(workspaceId)}/transactional-notifications?notification=${encodeURIComponent(notificationId)}`;
