import { authMode, type Config } from "#/config";

export type Logger = {
  debug?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
};

/**
 * The headers every request carries. Prometheus has no auth of its own: what
 * this satisfies is whatever sits in front of it (an ingress with basic auth,
 * an OAuth proxy, a Mimir gateway), so there is nothing to refresh and a 401
 * is always final.
 */
export const authHeaders = (config: Config): Record<string, string> => {
  const mode = authMode(config);
  const auth: Record<string, string> =
    mode === "bearer"
      ? { Authorization: `Bearer ${config.token}` }
      : mode === "basic"
        ? {
            Authorization: `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`,
          }
        : {};
  // Explicit headers last, so PROMETHEUS_HEADERS can override anything above.
  return { ...auth, ...config.headers };
};
