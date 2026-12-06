import { describe, expect, it } from 'vitest';

import {
  buildConsoleBroadcastUrl,
  buildConsoleContactUrl,
  buildConsoleTransactionalUrl,
  readBooleanVar,
  readNotifuseConfig,
  validateNotifuseBaseUrl,
  validateWorkspaceId,
} from 'src/notifuse/config';

describe('readBooleanVar', () => {
  it('parses string booleans strictly', () => {
    expect(readBooleanVar('true')).toBe(true);
    expect(readBooleanVar(' TRUE ')).toBe(true);
    expect(readBooleanVar('false')).toBe(false);
    expect(readBooleanVar('')).toBe(false);
    expect(readBooleanVar(undefined)).toBe(false);
  });
});

describe('validateNotifuseBaseUrl', () => {
  it('accepts clean HTTPS URLs and strips trailing slashes', () => {
    expect(validateNotifuseBaseUrl('https://acme.notifuse.cloud///')).toEqual({
      ok: true,
      url: 'https://acme.notifuse.cloud',
    });
    expect(validateNotifuseBaseUrl('https://mail.example.org/notifuse/')).toEqual({
      ok: true,
      url: 'https://mail.example.org/notifuse',
    });
  });

  it('allows HTTP only for localhost and host.docker.internal', () => {
    expect(validateNotifuseBaseUrl('http://localhost:18081/')).toEqual({
      ok: true,
      url: 'http://localhost:18081',
    });
    expect(validateNotifuseBaseUrl('http://host.docker.internal:18081')).toEqual({
      ok: true,
      url: 'http://host.docker.internal:18081',
    });
    expect(validateNotifuseBaseUrl('http://127.0.0.1:8081')).toEqual({
      ok: true,
      url: 'http://127.0.0.1:8081',
    });
    expect(validateNotifuseBaseUrl('http://acme.notifuse.cloud').ok).toBe(false);
    expect(validateNotifuseBaseUrl('http://10.0.0.5:8081').ok).toBe(false);
  });

  it('blocks credentials, query strings, fragments, private IPs, IPv4-mapped IPv6, and metadata IPs', () => {
    expect(validateNotifuseBaseUrl('https://user:pass@acme.notifuse.cloud').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://acme.notifuse.cloud?x=1').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://acme.notifuse.cloud#frag').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://169.254.169.254').ok).toBe(false);
    expect(validateNotifuseBaseUrl('http://169.254.169.254').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://[::ffff:169.254.169.254]').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://[::ffff:127.0.0.1]').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://10.0.0.5').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://172.16.4.2').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://192.168.1.10').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://100.100.100.200').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://192.0.0.192').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://metadata.google.internal').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://redis.default.svc.cluster.local').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://[fd00:ec2::254]').ok).toBe(false);
    expect(validateNotifuseBaseUrl('https://[fc00::1]').ok).toBe(false);
    expect(
      validateNotifuseBaseUrl('http://localhost:18081', { allowLocalHosts: false }).ok,
    ).toBe(false);
  });
});

describe('validateWorkspaceId', () => {
  it('validates length and charset', () => {
    expect(validateWorkspaceId('acme_prod-1')).toEqual({
      ok: true,
      workspaceId: 'acme_prod-1',
    });
    expect(validateWorkspaceId('').ok).toBe(false);
    expect(validateWorkspaceId('a'.repeat(21)).ok).toBe(false);
    expect(validateWorkspaceId('acme/evil').ok).toBe(false);
  });
});

describe('readNotifuseConfig & URL builders', () => {
  it('reports missing variables cleanly', () => {
    expect(readNotifuseConfig({})).toEqual({
      configured: false,
      missing: ['NOTIFUSE_API_URL', 'NOTIFUSE_WORKSPACE_ID', 'NOTIFUSE_API_KEY'],
    });
  });

  it('uses optional NOTIFUSE_CONSOLE_URL when provided', () => {
    const result = readNotifuseConfig({
      NOTIFUSE_API_URL: 'http://host.docker.internal:18081/',
      NOTIFUSE_CONSOLE_URL: 'http://localhost:18081/',
      NOTIFUSE_WORKSPACE_ID: 'demo',
      NOTIFUSE_API_KEY: 'secret-key',
    });
    expect(result.configured).toBe(true);
    if (result.configured) {
      expect(result.config.apiUrl).toBe('http://host.docker.internal:18081');
      expect(result.config.consoleUrl).toBe('http://localhost:18081');
      expect(
        buildConsoleContactUrl(result.config.consoleUrl, 'demo', 'alice+1@acme.com'),
      ).toBe('http://localhost:18081/console/workspace/demo/contacts?contact=alice%2B1%40acme.com');
      expect(
        buildConsoleBroadcastUrl(result.config.consoleUrl, 'demo', 'bc/123'),
      ).toBe('http://localhost:18081/console/workspace/demo/broadcasts?broadcast=bc%2F123');
      expect(
        buildConsoleTransactionalUrl(result.config.consoleUrl, 'demo', 'welcome_email'),
      ).toBe(
        'http://localhost:18081/console/workspace/demo/transactional-notifications?notification=welcome_email',
      );
    }

    const selfTargeted = readNotifuseConfig({
      NOTIFUSE_API_URL: 'https://crm.acme.com/api',
      NOTIFUSE_WORKSPACE_ID: 'demo',
      NOTIFUSE_API_KEY: 'secret-key',
      TWENTY_API_URL: 'https://crm.acme.com',
    });
    expect(selfTargeted.configured).toBe(false);
  });
});
