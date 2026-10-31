import { z } from "zod";

import { PrometheusApiError, WritesDisabledError } from "#/client/errors";
import type { PromResult } from "#/client/prometheus";
import { TimeArgError } from "#/client/time";

export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/** Compact, not pretty-printed: indentation adds 19-41% to every row and no model needs it. */
export const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data ?? { ok: true }) }],
});

/**
 * `extra` is spread at the top level, so a `remedy` lands beside the error
 * rather than inside the upstream envelope, where it gets skimmed past.
 */
export const fail = (message: string, extra?: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ error: message, ...extra }) }],
  isError: true,
});

/** A thrown value as `{error, remedy?, status?, details?}`, for a tool error or a status field. */
export const describeError = (err: unknown): { error: string } & Record<string, unknown> => {
  if (err instanceof PrometheusApiError) {
    return {
      error: err.message,
      ...(err.remedy ? { remedy: err.remedy } : {}),
      status: err.status,
      ...(err.errors !== undefined ? { details: err.errors } : {}),
    };
  }
  if (err instanceof WritesDisabledError || err instanceof TimeArgError)
    return { error: err.message };
  if (err instanceof Error) return { error: err.message };
  return { error: "Unknown error", details: err };
};

/** Render a thrown value as a tool error, preserving upstream detail. */
export const toFailure = (err: unknown): ToolResult => {
  const { error, ...extra } = describeError(err);
  return fail(error, extra);
};

/** Run a tool body, JSON-formatting the result and turning errors into a tool error. */
export const wrap = async <T>(fn: () => Promise<T>): Promise<ToolResult> => {
  try {
    return ok(await fn());
  } catch (err) {
    return toFailure(err);
  }
};

/**
 * Carry Prometheus's warnings and infos onto a shaped result. They are the
 * part of a successful answer most worth reading: "results truncated due to
 * limit", or a hint that rate() was applied to something that is not a counter.
 */
export const withNotes = <T extends Record<string, unknown>>(
  shaped: T,
  res: Pick<PromResult<unknown>, "warnings" | "infos">,
): T & { warnings?: string[]; infos?: string[] } => ({
  ...shaped,
  ...(res.warnings ? { warnings: res.warnings } : {}),
  ...(res.infos ? { infos: res.infos } : {}),
});

/** Drop undefined values so we never send `{"start": undefined}` upstream. */
export const compact = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Case-insensitive substring match, the filter every list tool offers. */
export const matches = (
  needle: string | undefined,
  ...haystack: (string | undefined)[]
): boolean => {
  if (!needle) return true;
  const n = needle.toLowerCase();
  return haystack.some((h) => h?.toLowerCase().includes(n));
};

// ── Arg atoms ───────────────────────────────────────────────────────────────

export const queryArg = z
  .string()
  .min(1)
  .describe(
    'A PromQL expression, e.g. `sum by (namespace) (rate(http_requests_total{status=~"5.."}[5m]))`. ' +
      "Aggregate inside the expression (sum by, topk, count) rather than fetching raw series and " +
      "reading them: Prometheus does the arithmetic exactly and the answer is a fraction of the size.",
  );

const TIME_FORMS = "now, now-1h, -30m, an RFC3339 timestamp (2026-01-31T12:00:00Z) or unix seconds";

export const timeArg = (what: string, fallback?: string) =>
  z
    .string()
    .optional()
    .describe(`${what}: ${TIME_FORMS}.${fallback ? ` Defaults to ${fallback}.` : ""}`);

/**
 * A series selector. Prometheus calls this `match[]`; it is a selector, not a
 * full expression, so `rate(...)` here is a 400.
 */
export const selectorArg = z
  .string()
  .min(1)
  .optional()
  .describe(
    'A series selector to restrict to, e.g. `{namespace="monitoring"}` or `up{job=~"kube.*"}`. ' +
      "A selector only — no functions or operators. An empty matcher set `{}` is rejected by " +
      'Prometheus; use at least one non-empty matcher such as `{job=~".+"}`.',
  );

export const precisionArg = z
  .number()
  .int()
  .min(0)
  .max(17)
  .default(4)
  .describe(
    "Significant digits to round fractional values to (whole numbers are never rounded). " +
      "Defaults to 4; 0 returns the exact value. Raise it only when comparing values that " +
      "differ past the fourth digit.",
  );

export const searchArg = z
  .string()
  .min(1)
  .optional()
  .describe("Case-insensitive substring to filter by, e.g. `http`.");

/** Destructive tools require this, so an agent can never mutate something in passing. */
export const confirmArg = z
  .literal(true)
  .describe("Must be true. Explicit acknowledgement that this changes Prometheus's stored data.");
