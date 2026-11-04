// The Prometheus HTTP API (https://prometheus.io/docs/prometheus/latest/querying/api/).
//
// Every JSON answer is the same envelope:
//   { status: "success" | "error", data, errorType?, error?, warnings?, infos? }
// `warnings` and `infos` arrive on SUCCESSFUL responses too — "results
// truncated due to limit", PromQL hints about rate() on a gauge — so they are
// returned beside the data rather than dropped with the envelope.
//
// The query endpoints (`/query`, `/query_range`, `/series`, `/labels`) accept a
// form-encoded POST as well as GET. A long PromQL expression in a query string
// can exceed what a proxy in front of Prometheus accepts (nginx defaults to
// 8 KB of request line), so `read()` switches to POST past LONG_URL.
//
// Some paths answer outside the envelope: `/-/healthy` and `/-/reload` are
// plain text, and the admin endpoints answer 204 with no body.

import type { Logger } from "#/client/auth";
import { PrometheusApiError } from "#/client/errors";

/** Repeated keys (`match[]`) are arrays; undefined values are dropped. */
export type Params = Record<string, string | number | boolean | string[] | undefined>;

export type PromResult<T> = { data: T; warnings?: string[]; infos?: string[] };

const LONG_URL = 4000;

export const backoffMs = (attempt: number): number => Math.min(500 * 2 ** attempt, 4000);

export const retryAfterMs = (res: Response): number | undefined => {
  const header = res.headers.get("Retry-After");
  if (header === null) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), 30) * 1000 : undefined;
};

export const encodeParams = (params: Params = {}): URLSearchParams => {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    for (const item of Array.isArray(v) ? v : [v]) search.append(k, String(item));
  }
  return search;
};

type Envelope = {
  status?: string;
  data?: unknown;
  errorType?: string;
  error?: string;
  warnings?: string[];
  infos?: string[];
};

const isHtml = (value: unknown): boolean => typeof value === "string" && /^\s*</.test(value);

const isEnvelope = (value: unknown): value is Envelope =>
  typeof value === "object" && value !== null && "status" in value;

/**
 * What to do about a failed request — the half of an error a model acts on.
 * Prometheus's `errorType` is more specific than the status, so it wins.
 */
export const remedyFor = (
  status: number,
  errorType?: string,
  error?: string,
): string | undefined => {
  if (errorType === "bad_data") {
    return /parse error/.test(error ?? "")
      ? "The PromQL does not parse; the position is line:column into the expression. " +
          "Fix the expression rather than retrying it."
      : "A parameter was rejected. Times are RFC3339, unix seconds or now-<duration>; " +
          "durations look like 30s, 5m, 1h30m.";
  }
  if (errorType === "timeout" || errorType === "canceled") {
    return (
      "The query ran out of time. Narrow the selector with more label matchers, shorten the " +
      "range, raise the step, or aggregate (sum by ...) inside the expression."
    );
  }
  if (errorType === "execution" && /too many samples/.test(error ?? "")) {
    return (
      "The query would load more samples than Prometheus allows. Shorten the range, raise the " +
      "step, or narrow the selector."
    );
  }
  // Switched-off APIs, as Prometheus words them: the admin API answers an
  // `unavailable` error (HTTP 500), the lifecycle API a plain-text 403.
  if (/admin APIs disabled/.test(error ?? "")) {
    return (
      "Prometheus runs without --web.enable-admin-api, so the admin endpoints are off. Turning " +
      "them on means restarting it with the flag (prometheus.prometheusSpec.enableAdminAPI in " +
      "kube-prometheus-stack)."
    );
  }
  if (/Lifecycle API is not enabled/.test(error ?? "")) {
    return (
      "Prometheus runs without --web.enable-lifecycle, so /-/reload is off. Under " +
      "prometheus-operator the config-reloader sidecar reloads on its own."
    );
  }
  if (status === 401) {
    return (
      "The credentials were rejected. Check PROMETHEUS_USERNAME / PROMETHEUS_PASSWORD (basic " +
      "auth) or PROMETHEUS_TOKEN (bearer), and that they belong to the proxy in front of " +
      "PROMETHEUS_URL."
    );
  }
  if (status === 403) return "Authenticated, but not allowed to reach this endpoint.";
  if (status === 404) {
    return (
      "Not found. Check that PROMETHEUS_URL includes any path prefix Prometheus is served " +
      "under. Prometheus-compatible backends such as Thanos and Mimir do not implement the " +
      "admin API."
    );
  }
  if (status === 405 || status === 501) {
    return "This endpoint is not available on this server (an older Prometheus, or a Prometheus-compatible backend).";
  }
  if (status === 429) return "Rate limited. Wait a moment before calling again.";
  return undefined;
};

/** 5xx that a retry can fix: a proxy or a starting server. Not a query timeout. */
const retryable = (status: number, envelope: Envelope | undefined): boolean => {
  if (status === 429) return true;
  if (status < 500) return false;
  // A real Prometheus error (`timeout`, `execution`, `internal`) answers the
  // same again, and retrying a query timeout triples the load that caused it.
  if (envelope?.errorType !== undefined && envelope.errorType !== "unavailable") return false;
  return status === 502 || status === 503 || status === 504;
};

export type PrometheusClientOptions = {
  baseUrl: string;
  headers: Record<string, string>;
  timeoutSeconds: number;
  maxRetries: number;
  userAgent: string;
  fetch?: typeof fetch;
  logger?: Logger;
};

export class PrometheusClient {
  readonly baseUrl: string;
  readonly timeoutSeconds: number;
  private readonly headers: Record<string, string>;
  private readonly maxRetries: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger | undefined;

  constructor(opts: PrometheusClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.headers = opts.headers;
    this.timeoutSeconds = opts.timeoutSeconds;
    this.maxRetries = opts.maxRetries;
    this.userAgent = opts.userAgent;
    this.fetchImpl = opts.fetch ?? fetch;
    this.logger = opts.logger;
  }

  async get<T = unknown>(path: string, params?: Params): Promise<PromResult<T>> {
    return this.request<T>("GET", path, { params });
  }

  /** A read on an endpoint that also takes a form POST: GET unless the URL would be too long. */
  async read<T = unknown>(path: string, params: Params): Promise<PromResult<T>> {
    const search = encodeParams(params);
    return this.baseUrl.length + path.length + search.toString().length > LONG_URL
      ? this.request<T>("POST", path, { form: params })
      : this.request<T>("GET", path, { params });
  }

  async request<T = unknown>(
    method: "GET" | "POST" | "PUT",
    path: string,
    opts: { params?: Params; form?: Params } = {},
  ): Promise<PromResult<T>> {
    const url = new URL(`${this.baseUrl}${path}`);
    url.search = encodeParams(opts.params).toString();
    const body = opts.form ? encodeParams(opts.form).toString() : undefined;

    let attempt = 0;
    for (;;) {
      this.logger?.debug?.(`${method} ${url.pathname} (attempt ${attempt + 1})`);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers: {
            "User-Agent": this.userAgent,
            Accept: "application/json",
            ...(body !== undefined ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
            ...this.headers,
          },
          ...(body !== undefined ? { body } : {}),
          // A little past the query timeout, so Prometheus's own timeout error
          // (which names the problem) arrives before ours.
          signal: AbortSignal.timeout((this.timeoutSeconds + 5) * 1000),
        });
      } catch (err) {
        throw networkError(method, path, err);
      }

      const text = await res.text();
      let parsed: unknown = undefined;
      if (text) {
        // A proxy's 502 page is HTML; parsing it must not hide the status.
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text.slice(0, 500);
        }
      }
      const envelope = isEnvelope(parsed) ? parsed : undefined;

      if (!res.ok && retryable(res.status, envelope) && attempt < this.maxRetries) {
        const delay = retryAfterMs(res) ?? backoffMs(attempt);
        this.logger?.warn?.(`HTTP ${res.status} on ${path} — retrying in ${delay}ms`);
        await new Promise((r) => setTimeout(r, delay));
        attempt += 1;
        continue;
      }

      if (!res.ok || envelope?.status === "error") {
        // Outside the envelope (`/-/reload`), the plain-text body is the error.
        const remedy = remedyFor(
          res.status,
          envelope?.errorType,
          envelope?.error ?? (typeof parsed === "string" ? parsed : undefined),
        );
        const message = envelope?.error
          ? `${envelope.errorType ?? "error"}: ${envelope.error}`
          : `${method} ${path} failed: HTTP ${res.status} ${res.statusText}`.trim();
        throw new PrometheusApiError(message, {
          status: res.status,
          ...(envelope?.errorType ? { errorType: envelope.errorType } : {}),
          ...(remedy ? { remedy } : {}),
          // The envelope's own fields are already in the message, and a proxy's
          // HTML error page says nothing the status does not.
          ...(envelope || parsed === undefined || isHtml(parsed) ? {} : { errors: parsed }),
        });
      }

      // No Prometheus endpoint answers HTML. A 2xx page is a proxy's sign-in
      // page, reached through a redirect fetch followed; read as data, it
      // would make a tool crash on its shape or report the server reachable.
      if (!envelope && isHtml(parsed)) {
        throw new PrometheusApiError(
          `${method} ${path} answered with an HTML page, not the Prometheus API (HTTP ${res.status})`,
          {
            status: res.status,
            remedy:
              "Something in front of Prometheus answered instead, usually an SSO proxy's login " +
              "page. Check the credentials it expects (PROMETHEUS_TOKEN, or PROMETHEUS_HEADERS " +
              "for a service token), and that PROMETHEUS_URL points at Prometheus itself.",
          },
        );
      }
      if (!envelope) return { data: parsed as T };
      return {
        data: envelope.data as T,
        ...(envelope.warnings?.length ? { warnings: envelope.warnings } : {}),
        ...(envelope.infos?.length ? { infos: envelope.infos } : {}),
      };
    }
  }
}

const networkError = (method: string, path: string, err: unknown): PrometheusApiError => {
  const timedOut =
    err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
  // fetch() hides the real reason (ENOTFOUND, ECONNREFUSED, a TLS failure) in `cause`.
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined;
  const reason = timedOut
    ? "timed out"
    : (cause ?? (err instanceof Error ? err.message : String(err)));
  return new PrometheusApiError(`${method} ${path} failed: ${reason}`, {
    status: 0,
    remedy: timedOut
      ? "No answer before PROMETHEUS_TIMEOUT. Narrow the query, or raise PROMETHEUS_TIMEOUT."
      : "Prometheus could not be reached. Check PROMETHEUS_URL, DNS and VPN; a self-signed " +
        "certificate needs NODE_EXTRA_CA_CERTS.",
  });
};
