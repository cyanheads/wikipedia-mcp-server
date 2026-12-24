/**
 * @fileoverview The script `variant` input of the read tools whose text an edition's language
 * converter can convert: its input and output fields, the pre-read check behind `invalid_variant`,
 * and the `invalid_language` failure that names the right call when `language` holds a variant code.
 * @module mcp-server/tools/utils/script-variant
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type {
  ScriptVariant,
  VariantResolution,
  WikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';

/**
 * The service lookups the checks below make, and the single-instance override (`baseUrl`) that
 * decides whose variant list they check.
 */
type VariantLookups = Pick<WikipediaService, 'baseUrl' | 'isUnknownEdition' | 'resolveVariant'>;

/** The request context those lookups take. */
type LookupContext = Parameters<WikipediaService['resolveVariant']>[2];

/**
 * How long the `invalid_language` wording waits on a variant list nothing has cached yet before it
 * gives the plain message. The lookup itself keeps running and caches the list for later callers.
 */
const VARIANT_HINT_WAIT_MS = 1_000;

/** The optional `variant` input. */
export const variantInput = z
  .string()
  .optional()
  .describe(
    'Script variant to convert the returned text to, on an edition with a language converter: "zh-hans", "zh-hant", "zh-cn", or "zh-tw" on zh; "sr-ec" (Cyrillic) or "sr-el" (Latin) on sr; "uz-latn" or "uz-cyrl" on uz. Pass the edition as language and the variant here. Matched case-insensitively against the edition\'s own list; an edition without a converter, such as en, accepts none. Omit it, or pass "", to read the text as stored. title and the other identifiers stay as stored, so title still chains into other calls. When title is a variant-path Wikipedia URL (e.g. /zh-cn/…), variant defaults to that path\'s variant and must match if supplied.',
  );

/** The `variant` output field, present only when a variant was applied. */
export const variantOutput = z
  .string()
  .optional()
  .describe(
    'Script variant the text was converted to, spelled as the edition lists it ("zh-cn" for "zh-CN"). Absent when no variant was requested.',
  );

/** The `data` of an `invalid_variant` failure: the codes the edition accepts, none on en. */
type InvalidVariantData = {
  language: string;
  recovery: { hint: string };
  variant: string;
  variants: readonly string[];
};

/** What {@link checkVariant} found: the variant to read with, or the `invalid_variant` failure. */
export type VariantCheck =
  | Extract<VariantResolution, { ok: true }>
  | { ok: false; message: string; data: InvalidVariantData };

/** A list of codes as the messages below quote it. */
const quoted = (codes: readonly string[]) => codes.map((code) => `"${code}"`).join(', ');

/**
 * Check the caller's `variant` against the script variants the `language` edition converts to.
 * Call it after the handler's `language` and `title` gates and before any read, then
 * `throw ctx.fail('invalid_variant', check.message, check.data)` on a failure; on success, pass
 * `check.variant` to the read and echo it as the `variant` output when it is set.
 *
 * An omitted `variant` and `""` alike are no variant and cost no request. Any other code costs the
 * edition's variant-list lookup, cached per edition, which throws `ServiceUnavailable` when the list
 * cannot be read and none is cached. Under a single-instance override every read goes to the
 * configured host, so its list is the one checked, and the messages name that host rather than the
 * `language` edition.
 */
export async function checkVariant(
  svc: VariantLookups,
  language: string,
  variant: string | undefined,
  ctx: LookupContext,
): Promise<VariantCheck> {
  if (!variant) return { ok: true };
  const resolution = await svc.resolveVariant(language, variant, ctx);
  if (resolution.ok) return resolution;
  const { variants } = resolution;
  const owner = svc.baseUrl ? 'the configured Wikipedia host' : `the "${language}" edition`;
  if (variants.length === 0) {
    return {
      ok: false,
      message: `Variant "${variant}" cannot apply: ${owner} has no script variants. Omit variant to read its text as stored.`,
      data: {
        language,
        variant,
        variants,
        recovery: { hint: `Omit variant: ${owner} has no script variants.` },
      },
    };
  }
  return {
    ok: false,
    message: `Variant "${variant}" is not one ${owner} converts to. Its variants are ${quoted(variants)}.`,
    data: {
      language,
      variant,
      variants,
      recovery: {
        hint: 'Pass one of the listed variants as variant, or omit variant to read the text as stored.',
      },
    },
  };
}

/**
 * The edition and variant a `language` value names when it is a script variant code rather than an
 * edition (`zh-cn` of `zh`), read against the edition its first subtag names. `undefined` for a code
 * with no second subtag, whose first subtag names no edition, or that the edition does not list.
 *
 * A variant list that cannot be read, or that is not cached and takes longer than
 * {@link VARIANT_HINT_WAIT_MS} to arrive, is `undefined` too: the `language` is invalid either way,
 * and the lookup only words the failure. The caller's own cancellation still rethrows.
 */
async function variantOfEdition(
  svc: VariantLookups,
  language: string,
  ctx: LookupContext,
): Promise<{ edition: string; variant: ScriptVariant } | undefined> {
  const separator = language.indexOf('-');
  if (separator < 0) return;
  const edition = language.slice(0, separator).toLowerCase();
  if (await svc.isUnknownEdition(edition, ctx)) return;
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), VARIANT_HINT_WAIT_MS);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, wait.signal]) : wait.signal;
  try {
    const resolution = await svc.resolveVariant(edition, language, { ...ctx, signal });
    return resolution.ok && resolution.variant
      ? { edition, variant: resolution.variant }
      : undefined;
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    if (wait.signal.aborted) return;
    if (err instanceof McpError && err.code === JsonRpcErrorCode.ServiceUnavailable) return;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The `invalid_language` failure for a well-formed `language` that `isUnknownEdition` rejected:
 * `throw ctx.fail('invalid_language', failure.message, failure.data)`. When the code is a script
 * variant of an edition, the message and recovery hint name the call that reads it
 * (`language: "zh"` with `variant: "zh-cn"`); otherwise the message is the one every tool gives.
 *
 * A code with a second subtag costs one lookup of its first subtag's variant list, waited on for at
 * most {@link VARIANT_HINT_WAIT_MS}; the edition index that lookup consults is already loaded by the
 * handler's own `isUnknownEdition` call.
 */
export async function unknownEditionFailure(
  svc: VariantLookups,
  language: string,
  ctx: LookupContext,
): Promise<{ message: string; data: { language: string; recovery?: { hint: string } } }> {
  const asVariant = await variantOfEdition(svc, language, ctx);
  if (!asVariant) {
    return {
      message: `Language edition "${language}" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".`,
      data: { language },
    };
  }
  const hint = `Pass language: "${asVariant.edition}" with variant: "${asVariant.variant}".`;
  return {
    message: `Language edition "${language}" does not exist on Wikipedia: "${language}" is a script variant of the "${asVariant.edition}" edition. ${hint}`,
    data: { language, recovery: { hint } },
  };
}
