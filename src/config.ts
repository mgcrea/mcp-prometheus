import { z } from "zod";

import { parseDuration } from "#/client/time";

const ConfigSchema = z
  .object({
    /**
     * The Prometheus base URL, including any path prefix the server is mounted
     * under (`--web.route-prefix`, or Mimir's `/prometheus`). API paths are
     * appended to it, so `https://host/prometheus` reaches
     * `https://host/prometheus/api/v1/query`.
     */
    url: z.url().optional(),
    username: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    token: z.string().min(1).optional(),
    /**
     * Extra request headers, for what neither basic nor bearer auth covers:
     * `X-Scope-OrgID` on Mimir/Cortex/Thanos, a Cloudflare Access service token.
     */
    headers: z.record(z.string(), z.string()).default({}),
    allowWrites: z.boolean().default(false),
    /** Seconds. Sent to Prometheus as the query `timeout`, and bounds the HTTP request. */
    timeoutSeconds: z.number().positive().max(600).default(30),
    maxRetries: z.number().int().nonnegative().max(10).default(2),
    uiLinks: z.boolean().default(true),
    /**
     * Problems found while reading the environment. Deliberately data, not a
     * thrown error: an MCP server that exits on startup shows up in the client
     * as a bare "Connection closed", with stderr swallowed, so the one message
     * that would have explained the problem never reaches anyone. These are
     * reported through prometheus_auth_status instead.
     */
    problems: z.array(z.string()).default([]),
    /**
     * Tuning values that could not be read and were replaced by their default.
     * Unlike `problems` they disable nothing: a wrong timeout is no reason to
     * lose every tool. Reported by prometheus_auth_status and at startup.
     */
    warnings: z.array(z.string()).default([]),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;

export type AuthMode = "basic" | "bearer" | "none";

const TRUE_WORDS = ["1", "true", "yes", "on"];
const FALSE_WORDS = ["0", "false", "no", "off"];

/** An unrecognised spelling is left to the default and warned about, never guessed. */
const parseBool = (name: string, value: string | undefined, warnings: string[]) => {
  const t = trimmed(value);
  if (t === undefined) return undefined;
  if (TRUE_WORDS.includes(t.toLowerCase())) return true;
  if (FALSE_WORDS.includes(t.toLowerCase())) return false;
  warnings.push(`${name}="${t}" is not one of 1/0, true/false, yes/no, on/off; using the default.`);
  return undefined;
};

const parseNumber = (value: string | undefined): number | undefined => {
  const t = trimmed(value);
  if (t === undefined) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * A value the schema would reject becomes undefined, so it takes the default:
 * a bad tuning knob is not worth refusing to start over. The bounds live only
 * in the schema.
 */
const withinSchema = <T>(schema: z.ZodType<T>, value: T | undefined): T | undefined =>
  value !== undefined && schema.safeParse(value).success ? value : undefined;

/** withinSchema for an env var, warning when a value was set but cannot be used. */
const tuning = <T>(
  name: string,
  raw: string | undefined,
  value: T | undefined,
  schema: z.ZodType<T>,
  expected: string,
  warnings: string[],
): T | undefined => {
  const t = trimmed(raw);
  if (t === undefined) return undefined;
  const kept = withinSchema(schema, value);
  if (kept === undefined) warnings.push(`${name}="${t}" is not ${expected}; using the default.`);
  return kept;
};

/** Maps "" to undefined, so an empty env var means "unset" rather than "empty". */
const trimmed = (value: string | undefined): string | undefined => {
  const t = value?.trim();
  return t ? t : undefined;
};

const parseHeaders = (
  value: string | undefined,
  problems: string[],
): Record<string, string> | undefined => {
  const t = trimmed(value);
  if (t === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(t);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.values(parsed).every((v) => typeof v === "string")
    ) {
      return parsed as Record<string, string>;
    }
  } catch {
    // Reported below.
  }
  problems.push(
    'PROMETHEUS_HEADERS must be a JSON object of string values, e.g. {"X-Scope-OrgID":"tenant-1"}.',
  );
  return undefined;
};

/**
 * Environment only: the server persists nothing of its own, so there is no
 * config file to merge with.
 */
export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const problems: string[] = [];
  const warnings: string[] = [];

  let url = trimmed(env.PROMETHEUS_URL);
  if (url !== undefined) {
    try {
      const parsed = new URL(url);
      if (parsed.username || parsed.password) {
        // Credentials in the URL would be printed by every log line and error
        // message that names the URL. Move them where they are never echoed.
        problems.push(
          "PROMETHEUS_URL contains credentials. Move them to PROMETHEUS_USERNAME and " +
            "PROMETHEUS_PASSWORD, which are never echoed back.",
        );
        url = undefined;
      } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        problems.push(`PROMETHEUS_URL must be http(s), got ${parsed.protocol}`);
        url = undefined;
      }
    } catch {
      problems.push("PROMETHEUS_URL is not a valid URL, e.g. https://prometheus.example.com");
      url = undefined;
    }
  }

  const username = trimmed(env.PROMETHEUS_USERNAME);
  const password = trimmed(env.PROMETHEUS_PASSWORD);
  const token = trimmed(env.PROMETHEUS_TOKEN);
  if ((username === undefined) !== (password === undefined)) {
    problems.push(
      "Set both PROMETHEUS_USERNAME and PROMETHEUS_PASSWORD for basic auth, or neither.",
    );
  }
  if (token !== undefined && (username !== undefined || password !== undefined)) {
    // Not guessed: whichever one won, half the configuration would be silently ignored.
    problems.push("PROMETHEUS_TOKEN and PROMETHEUS_USERNAME/PASSWORD are both set; keep only one.");
  }

  // `60s` and `2m` as well as bare seconds: the duration grammar Prometheus's
  // own `timeout` parameter uses, and what people write for a timeout.
  const rawTimeout = trimmed(env.PROMETHEUS_TIMEOUT);
  const timeoutSeconds =
    rawTimeout !== undefined ? (parseDuration(rawTimeout) ?? parseNumber(rawTimeout)) : undefined;
  const maxRetries = parseNumber(env.PROMETHEUS_MAX_RETRIES);

  return ConfigSchema.parse({
    url,
    username,
    password,
    token,
    headers: parseHeaders(env.PROMETHEUS_HEADERS, problems),
    allowWrites: parseBool("PROMETHEUS_ALLOW_WRITES", env.PROMETHEUS_ALLOW_WRITES, warnings),
    timeoutSeconds: tuning(
      "PROMETHEUS_TIMEOUT",
      env.PROMETHEUS_TIMEOUT,
      timeoutSeconds,
      ConfigSchema.shape.timeoutSeconds.unwrap(),
      "seconds or a duration up to 10m, e.g. 60 or 60s",
      warnings,
    ),
    maxRetries: tuning(
      "PROMETHEUS_MAX_RETRIES",
      env.PROMETHEUS_MAX_RETRIES,
      maxRetries,
      ConfigSchema.shape.maxRetries.unwrap(),
      "a whole number from 0 to 10",
      warnings,
    ),
    uiLinks: parseBool("PROMETHEUS_UI_LINKS", env.PROMETHEUS_UI_LINKS, warnings),
    problems,
    warnings,
  });
};

export const authMode = (config: Config): AuthMode =>
  config.token ? "bearer" : config.username && config.password ? "basic" : "none";

/** A URL and no contradictions. Prometheus itself needs no auth, so none is required. */
export const isConfigured = (config: Config): boolean =>
  Boolean(config.url) && config.problems.length === 0;

/** Returned by prometheus_auth_status and printed to stderr at startup. */
export const setupInstructions = (config: Config): string[] => [
  ...config.problems,
  ...(config.url || config.problems.some((p) => p.startsWith("PROMETHEUS_URL"))
    ? []
    : [
        "Set PROMETHEUS_URL to the Prometheus base URL (e.g. https://prometheus.example.com, " +
          "including any path prefix), then restart the server. Add PROMETHEUS_USERNAME and " +
          "PROMETHEUS_PASSWORD for basic auth, or PROMETHEUS_TOKEN for a bearer token, if a " +
          "proxy in front of it requires one.",
      ]),
];
