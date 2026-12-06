/**
 * @fileoverview Tests for server-specific configuration and default User-Agent derivation (#97).
 * @module tests/config/server-config.test
 */

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultUserAgent, parseServerConfig } from '@/config/server-config.js';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

describe('server-config — WIKIPEDIA_USER_AGENT default (#97)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('builds defaultUserAgent from the provided server version matching package.json', () => {
    expect(defaultUserAgent(pkg.version)).toBe(
      `wikipedia-mcp-server/${pkg.version} (https://github.com/cyanheads/wikipedia-mcp-server)`,
    );
    expect(defaultUserAgent('9.8.7')).toBe(
      'wikipedia-mcp-server/9.8.7 (https://github.com/cyanheads/wikipedia-mcp-server)',
    );
  });

  it.each([
    ['unset', {}],
    ['empty string', { WIKIPEDIA_USER_AGENT: '' }],
    ['whitespace-only', { WIKIPEDIA_USER_AGENT: '   \t\n ' }],
    ['unsubstituted env placeholder', { WIKIPEDIA_USER_AGENT: `\${WIKIPEDIA_USER_AGENT}` }],
    ['unsubstituted manifest placeholder', { WIKIPEDIA_USER_AGENT: `\${user_config.user_agent}` }],
  ])(
    'leaves userAgent undefined when WIKIPEDIA_USER_AGENT is %s so setup falls back to defaultUserAgent',
    (_label, env) => {
      const config = parseServerConfig(env);
      expect(config.userAgent).toBeUndefined();
      expect(config.userAgent ?? defaultUserAgent(pkg.version)).toBe(
        `wikipedia-mcp-server/${pkg.version} (https://github.com/cyanheads/wikipedia-mcp-server)`,
      );
    },
  );

  it('uses an explicit non-empty WIKIPEDIA_USER_AGENT verbatim', () => {
    const custom = 'my-wiki-client/2.1 (https://example.org/bot)';
    expect(parseServerConfig({ WIKIPEDIA_USER_AGENT: custom }).userAgent).toBe(custom);
    const embedded = `my-client/\${custom}`;
    expect(parseServerConfig({ WIKIPEDIA_USER_AGENT: embedded }).userAgent).toBe(embedded);
  });

  it('caches parsed config through getServerConfig()', async () => {
    vi.stubEnv('WIKIPEDIA_USER_AGENT', '');
    vi.resetModules();
    const { getServerConfig } = await import('@/config/server-config.js');
    const first = getServerConfig();
    expect(first.userAgent).toBeUndefined();
    expect(getServerConfig()).toBe(first);
  });
});
