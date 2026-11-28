/**
 * @fileoverview Tests for the shared script-variant helper of the read tools (#88): the `""`
 * normalization, the `invalid_variant` check and its messages, and the `invalid_language` failure
 * for a variant code passed as `language`, through the real service over a fetch fake.
 * @module tests/mcp-server/tools/utils/script-variant.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  checkVariant,
  unknownEditionFailure,
  variantInput,
  variantOutput,
} from '@/mcp-server/tools/utils/script-variant.js';
import {
  getWikipediaService,
  initWikipediaService,
  type WikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { ZH_VARIANTS } from '../../../helpers/zh-variants.js';

/** A StorageService with nothing cached, so every variant list is read from the fetch fake. */
function fakeStorage(): StorageService {
  return { get: async () => null, set: async () => undefined } as unknown as StorageService;
}

/** `meta=siteinfo&siprop=general` per edition host: zh and sr list variants, en has no key. */
const SITEINFO: Record<string, unknown> = {
  'zh.wikipedia.org': {
    query: { general: { lang: 'zh', variants: ZH_VARIANTS.map((code) => ({ code })) } },
  },
  'sr.wikipedia.org': {
    query: {
      general: { lang: 'sr', variants: ['sr', 'sr-ec', 'sr-el'].map((code) => ({ code })) },
    },
  },
  'en.wikipedia.org': { query: { general: { lang: 'en' } } },
};

/** Serve each host's siteinfo, or `body` for every host when given; any other request fails. */
function upstream(body?: unknown) {
  const http = createFetchMock([
    {
      match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
      respond: (request) => Response.json(body ?? SITEINFO[new URL(request.url).host]),
    },
  ]);
  http.install();
  onTestFinished(() => {
    http.restore();
  });
  return http;
}

/** The host of every request the fake served, in order. */
const hostsOf = (http: ReturnType<typeof upstream>) =>
  http.calls.map((call) => new URL(call.request.url).host);

let svc: WikipediaService;

beforeEach(() => {
  vi.restoreAllMocks();
  initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
  svc = getWikipediaService();
  vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
    hosts: {
      en: 'https://en.wikipedia.org',
      zh: 'https://zh.wikipedia.org',
      sr: 'https://sr.wikipedia.org',
      'zh-yue': 'https://zh-yue.wikipedia.org',
    },
    fetchedAt: '2026-11-27T00:00:00.000Z',
  });
});

describe('script variant fields', () => {
  it('accepts an omitted variant and "" on input, and describes what a variant selects', () => {
    expect(variantInput.parse(undefined)).toBeUndefined();
    expect(variantInput.parse('')).toBe('');
    expect(variantInput.description).toContain('"zh-cn"');
    expect(variantInput.description).toContain('"sr-el"');
    expect(variantInput.description).toContain('title and the other identifiers stay as stored');
    expect(variantOutput.parse(undefined)).toBeUndefined();
  });
});

describe('checkVariant', () => {
  it.each([
    ['omitted', undefined],
    ['""', ''],
  ])('reads with no variant and no lookup when variant is %s', async (_name, variant) => {
    const http = upstream();
    const ctx = createMockContext();

    await expect(checkVariant(svc, 'zh', variant, ctx)).resolves.toEqual({ ok: true });
    expect(http.calls).toHaveLength(0);
  });

  it('matches a code case-insensitively and returns it in the list spelling', async () => {
    const http = upstream();
    const ctx = createMockContext();

    await expect(checkVariant(svc, 'zh', 'zh-CN', ctx)).resolves.toEqual({
      ok: true,
      variant: 'zh-cn',
    });
    await expect(checkVariant(svc, 'sr', 'SR-EL', ctx)).resolves.toEqual({
      ok: true,
      variant: 'sr-el',
    });
    expect(hostsOf(http)).toEqual(['zh.wikipedia.org', 'sr.wikipedia.org']);
  });

  it("names the edition's codes for a code it does not list", async () => {
    const http = upstream();

    await expect(checkVariant(svc, 'zh', 'zh-xx', createMockContext())).resolves.toEqual({
      ok: false,
      message:
        'Variant "zh-xx" is not one the "zh" edition converts to. Its variants are "zh", "zh-hans", "zh-hant", "zh-cn", "zh-hk", "zh-mo", "zh-my", "zh-sg", "zh-tw".',
      data: {
        language: 'zh',
        variant: 'zh-xx',
        variants: ZH_VARIANTS,
        recovery: {
          hint: 'Pass one of the listed variants as variant, or omit variant to read the text as stored.',
        },
      },
    });
    expect(hostsOf(http)).toEqual(['zh.wikipedia.org']);
  });

  it('says an edition without a converter has no variants and to omit variant', async () => {
    upstream();

    await expect(checkVariant(svc, 'en', 'zh-cn', createMockContext())).resolves.toEqual({
      ok: false,
      message:
        'Variant "zh-cn" cannot apply: the "en" edition has no script variants. Omit variant to read its text as stored.',
      data: {
        language: 'en',
        variant: 'zh-cn',
        variants: [],
        recovery: { hint: 'Omit variant: the "en" edition has no script variants.' },
      },
    });
  });

  it.each([
    {
      host: 'https://zh.wikipedia.org',
      language: 'sr',
      variant: 'sr-el',
      variants: ZH_VARIANTS,
      message:
        'Variant "sr-el" is not one the configured Wikipedia host converts to. Its variants are "zh", "zh-hans", "zh-hant", "zh-cn", "zh-hk", "zh-mo", "zh-my", "zh-sg", "zh-tw".',
      hint: 'Pass one of the listed variants as variant, or omit variant to read the text as stored.',
    },
    {
      host: 'https://en.wikipedia.org',
      language: 'zh',
      variant: 'zh-cn',
      variants: [],
      message:
        'Variant "zh-cn" cannot apply: the configured Wikipedia host has no script variants. Omit variant to read its text as stored.',
      hint: 'Omit variant: the configured Wikipedia host has no script variants.',
    },
  ])(
    'names the configured host, whose list it checked, under a single-instance override ($host)',
    async ({ host, language, variant, variants, message, hint }) => {
      initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test', host);
      const http = upstream();

      await expect(
        checkVariant(getWikipediaService(), language, variant, createMockContext()),
      ).resolves.toEqual({
        ok: false,
        message,
        data: { language, variant, variants, recovery: { hint } },
      });
      expect(hostsOf(http)).toEqual([new URL(host).host]);
    },
  );

  it('lets a failed variant-list lookup propagate as ServiceUnavailable', async () => {
    upstream({ error: { code: 'internal_api_error' } });

    await expect(checkVariant(svc, 'zh', 'zh-cn', createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
  });
});

describe('unknownEditionFailure', () => {
  const PLAIN = (language: string) =>
    `Language edition "${language}" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".`;

  it.each([
    { language: 'zh-cn', edition: 'zh', variant: 'zh-cn' },
    { language: 'ZH-TW', edition: 'zh', variant: 'zh-tw' },
    { language: 'sr-el', edition: 'sr', variant: 'sr-el' },
  ])(
    'names language: "$edition" with variant: "$variant" for $language',
    async ({ language, edition, variant }) => {
      const http = upstream();
      const hint = `Pass language: "${edition}" with variant: "${variant}".`;

      await expect(unknownEditionFailure(svc, language, createMockContext())).resolves.toEqual({
        message: `Language edition "${language}" does not exist on Wikipedia: "${language}" is a script variant of the "${edition}" edition. ${hint}`,
        data: { language, recovery: { hint } },
      });
      expect(hostsOf(http)).toEqual([`${edition}.wikipedia.org`]);
    },
  );

  it.each([
    { name: 'a code its first subtag’s edition does not list', language: 'zh-xx', hosts: 1 },
    { name: 'a code whose first subtag names no edition', language: 'xx-yy', hosts: 0 },
    { name: 'a code with no second subtag', language: 'qqq', hosts: 0 },
    { name: 'a subtag of an edition without a converter', language: 'en-gb', hosts: 1 },
  ])('keeps the plain message for $name', async ({ language, hosts }) => {
    const http = upstream();

    await expect(unknownEditionFailure(svc, language, createMockContext())).resolves.toEqual({
      message: PLAIN(language),
      data: { language },
    });
    expect(http.calls).toHaveLength(hosts);
  });

  it('keeps the plain message when the variant list cannot be read', async () => {
    const http = upstream({ error: { code: 'internal_api_error' } });

    await expect(unknownEditionFailure(svc, 'zh-cn', createMockContext())).resolves.toEqual({
      message: PLAIN('zh-cn'),
      data: { language: 'zh-cn' },
    });
    expect(hostsOf(http)).toEqual(['zh.wikipedia.org']);
  });

  it('gives the plain message after 1 s on a slow variant list, and the hint once the list lands', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
        respond: () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => resolve(Response.json(SITEINFO['zh.wikipedia.org'])), 2_000);
          }),
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    let first: unknown;
    const pending = unknownEditionFailure(svc, 'zh-cn', createMockContext()).then((failure) => {
      first = failure;
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(first).toEqual({ message: PLAIN('zh-cn'), data: { language: 'zh-cn' } });
    await pending;

    // The lookup the first caller stopped waiting on lands and is cached for the next one.
    await vi.advanceTimersByTimeAsync(1_000);
    const hint = 'Pass language: "zh" with variant: "zh-cn".';
    await expect(unknownEditionFailure(svc, 'zh-cn', createMockContext())).resolves.toEqual({
      message: `Language edition "zh-cn" does not exist on Wikipedia: "zh-cn" is a script variant of the "zh" edition. ${hint}`,
      data: { language: 'zh-cn', recovery: { hint } },
    });
    expect(hostsOf(http)).toEqual(['zh.wikipedia.org']);
  });

  it("rethrows the caller's cancellation instead of answering with the plain message", async () => {
    const http = upstream();
    const controller = new AbortController();
    controller.abort(new Error('caller went away'));

    await expect(
      unknownEditionFailure(svc, 'zh-cn', createMockContext({ signal: controller.signal })),
    ).rejects.toThrow('caller went away');
    expect(http.calls).toHaveLength(0);
  });
});
