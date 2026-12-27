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

const BLOCKED_EXACT_HOSTS = new Set([
  'metadata',
  'instance-data',
  'metadata.google.internal',
  'metadata.goog',
  'kubernetes',
  'kubernetes.default',
  'kubernetes.default.svc',
  '169.254.169.254',
  '100.100.100.200',
  'fd00:ec2::254',
  '[fd00:ec2::254]',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.internal',
  '.local',
  '.localhost',
  '.svc',
  '.cluster.local',
];

export interface ValidateUrlOptions {
  allowLocalHosts?: boolean;
  forbiddenOrigins?: ReadonlySet<string>;
}

export const readBooleanVar = (value: string | undefined): boolean =>
  typeof value === 'string' && value.trim().toLowerCase() === 'true';

const parseIpv4Octets = (raw: string): [number, number, number, number] | null => {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(raw);
  if (!match) return null;
  const octets = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return octets as [number, number, number, number];
};

const isBlockedIpv4Octets = (
  [a, b, c, d]: [number, number, number, number],
  allowLoopback127001: boolean,
): boolean => {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT & cloud metadata)
  if (a === 127) {
    return !(allowLoopback127001 && b === 0 && c === 0 && d === 1);
  }
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 (Oracle IMDS) & TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // Multicast & reserved
  return false;
};

const parseIpv6Groups = (rawHost: string): number[] | null => {
  const bare = rawHost.replace(/^\[|\]$/g, '').split('%')[0]?.toLowerCase() ?? '';
  if (!bare.includes(':')) return null;

  const doubleColonParts = bare.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowTrailingV4: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const nums: number[] = [];
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const token = tokens[idx] ?? '';
      if (allowTrailingV4 && idx === tokens.length - 1 && token.includes('.')) {
        const v4 = parseIpv4Octets(token);
        if (!v4) return null;
        nums.push(((v4[0] << 8) | v4[1]) >>> 0, ((v4[2] << 8) | v4[3]) >>> 0);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      nums.push(Number.parseInt(token, 16));
    }
    return nums;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0] ?? '', false);
    const right = parseSide(doubleColonParts[1] ?? '', true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const full = parseSide(bare, true);
  if (!full || full.length !== 8) return null;
  return full;
};

export const isBlockedIpAddress = (
  rawIp: string,
  opts: { allowLoopback?: boolean } = {},
): boolean => {
  const allowLoopback = opts.allowLoopback === true;
  const trimmed = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');

  const v4 = parseIpv4Octets(trimmed);
  if (v4) {
    return isBlockedIpv4Octets(v4, allowLoopback);
  }

  const v6 = parseIpv6Groups(trimmed);
  if (!v6) return false;

  const g0 = v6[0] ?? 0;
  const g1 = v6[1] ?? 0;
  const g2 = v6[2] ?? 0;
  const g3 = v6[3] ?? 0;
  const g4 = v6[4] ?? 0;
  const g5 = v6[5] ?? 0;
  const g6 = v6[6] ?? 0;
  const g7 = v6[7] ?? 0;

  // Unspecified ::
  if (v6.every((g) => g === 0)) return true;

  // Loopback ::1
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return !allowLoopback;
  }

  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), or NAT64 (64:ff9b::/96)
  const isIpv4Mapped =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  const isIpv4Compat =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  const isNat64WellKnown =
    g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  const isNat64Local = g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001;

  if (isIpv4Mapped || isIpv4Compat || isNat64WellKnown || isNat64Local) {
    const embedded: [number, number, number, number] = [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    // Never allow loopback via IPv4-mapped IPv6.
    return isBlockedIpv4Octets(embedded, false);
  }

  // 6to4 (2002::/16) embeds an IPv4 address in g1..g2
  if (g0 === 0x2002) {
    const embedded: [number, number, number, number] = [
      (g1 >> 8) & 0xff,
      g1 & 0xff,
      (g2 >> 8) & 0xff,
      g2 & 0xff,
    ];
    if (isBlockedIpv4Octets(embedded, false)) return true;
  }

  // Unique Local fc00::/7 (includes AWS fd00:ec2::254)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // Link-Local fe80::/10
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // Multicast ff00::/8
  if ((g0 & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return true;

  return false;
};

export const isAllowedLocalDevHost = (rawHost: string): boolean =>
  ALLOWED_LOCAL_HTTP_HOSTS.has(rawHost.trim().toLowerCase());

const isBlockedHost = (rawHost: string, allowLocalHosts: boolean): boolean => {
  const host = rawHost.toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (BLOCKED_EXACT_HOSTS.has(host)) {
    return true;
  }

  if (ALLOWED_LOCAL_HTTP_HOSTS.has(host)) {
    return !allowLocalHosts;
  }

  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) {
      return true;
    }
  }

  return isBlockedIpAddress(host, { allowLoopback: false });
};

export const collectTwentyApiOrigins = (
  env: Record<string, string | undefined>,
): Set<string> => {
  const origins = new Set<string>();
  for (const raw of [env.TWENTY_API_URL, env.TWENTY_INTERNAL_API_URL]) {
    if (!raw?.trim()) continue;
    try {
      origins.add(new URL(raw.trim()).origin.toLowerCase());
    } catch {
      // Ignore malformed internal env value.
    }
  }
  return origins;
};

export const validateNotifuseBaseUrl = (
  rawUrl: string,
  options: ValidateUrlOptions = {},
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

  const allowLocalHosts = options.allowLocalHosts !== false;
  const hostname = parsed.hostname.toLowerCase();
  if (isBlockedHost(hostname, allowLocalHosts)) {
    return {
      ok: false,
      error: 'Private, link-local, metadata, and internal addresses are not allowed',
    };
  }

  if (options.forbiddenOrigins?.has(parsed.origin.toLowerCase())) {
    return {
      ok: false,
      error: 'Notifuse URL must not point to the Twenty server itself',
    };
  }

  if (parsed.protocol === 'https:') {
    // Allowed for any non-blocked host.
  } else if (parsed.protocol === 'http:') {
    if (!allowLocalHosts || !ALLOWED_LOCAL_HTTP_HOSTS.has(hostname)) {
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

  const urlOptions: ValidateUrlOptions = {
    allowLocalHosts: !readBooleanVar(env.NOTIFUSE_DISALLOW_LOCAL_HOSTS),
    forbiddenOrigins: collectTwentyApiOrigins(env),
  };

  const apiUrlResult = validateNotifuseBaseUrl(rawApiUrl, urlOptions);
  if (!apiUrlResult.ok) {
    return { configured: false, missing: [], invalid: `NOTIFUSE_API_URL: ${apiUrlResult.error}` };
  }

  const wsResult = validateWorkspaceId(rawWorkspaceId);
  if (!wsResult.ok) {
    return { configured: false, missing: [], invalid: `NOTIFUSE_WORKSPACE_ID: ${wsResult.error}` };
  }

  let consoleUrl = apiUrlResult.url;
  if (rawConsoleUrl) {
    const consoleUrlResult = validateNotifuseBaseUrl(rawConsoleUrl, urlOptions);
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

/** Names a Notifuse workspace, for the jobs that must not go on in another one. */
export const describeTarget = (config: { apiUrl: string; workspaceId: string }): string =>
  `${config.apiUrl} ${config.workspaceId}`;

/** Company sync follows contact sync: links would be out of date without it. */
export const isCompanySyncActive = (env: Record<string, string | undefined>): boolean =>
  readBooleanVar(env.COMPANY_SYNC_ENABLED) && readBooleanVar(env.CONTACT_SYNC_ENABLED);
