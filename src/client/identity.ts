// Which Prometheus is this? The URL picks the instance explicitly, so there is
// no tenant hidden inside a credential the way a Langfuse key hides its
// project. But kube-prometheus-stack names everything the same on every
// cluster (the hostname here is `prometheus-kube-prometheus-stack-prometheus-0`
// on all of them), so an .mcp.json copied between projects answers every query
// with plausible numbers from the wrong cluster. The version, hostname,
// external labels and URL host together are what tell them apart, and they are
// shown in the startup banner and in prometheus_auth_status.

import type { PrometheusClient } from "#/client/prometheus";
import type { Labels } from "#/client/shape";

export type Identity = {
  version?: string;
  hostname?: string;
  startTime?: string;
  retention?: string;
  externalLabels?: Labels;
  adminApi?: boolean;
  lifecycleApi?: boolean;
  /** Endpoints that did not answer: normal on Thanos, Mimir or VictoriaMetrics. */
  unavailable?: string[];
};

/**
 * Read `global.external_labels` out of the config YAML Prometheus serves. Not a
 * YAML parser: this is Prometheus's own serialization of its config, which is
 * stable (two-space indents, one `key: value` per line), and a parser would be
 * the only reason for a third runtime dependency.
 */
export const parseExternalLabels = (yaml: string): Labels => {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => /^\s*external_labels:\s*$/.test(l));
  if (start === -1) return {};
  const indent = (lines[start] as string).search(/\S/);
  const out: Labels = {};
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") continue;
    if (line.search(/\S/) <= indent) break;
    const m = /^\s*([^:]+):\s*(.*)$/.exec(line);
    if (m) out[(m[1] as string).trim()] = (m[2] as string).trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
};

type BuildInfo = { version: string };
type RuntimeInfo = { hostname?: string; startTime?: string; storageRetention?: string };

export const fetchIdentity = async (client: PrometheusClient): Promise<Identity> => {
  const [build, runtime, config, flags] = await Promise.allSettled([
    client.get<BuildInfo>("/api/v1/status/buildinfo"),
    client.get<RuntimeInfo>("/api/v1/status/runtimeinfo"),
    client.get<{ yaml: string }>("/api/v1/status/config"),
    client.get<Record<string, string>>("/api/v1/status/flags"),
  ]);
  // Nothing answered: surface the first error (bad credentials, unreachable),
  // which is the one worth reading.
  if ([build, runtime, config, flags].every((r) => r.status === "rejected")) {
    throw (build as PromiseRejectedResult).reason;
  }
  const unavailable: string[] = [];
  const value = <T>(r: PromiseSettledResult<{ data: T }>, name: string): T | undefined => {
    if (r.status === "fulfilled") return r.value.data;
    unavailable.push(name);
    return undefined;
  };
  const b = value(build, "buildinfo");
  const rt = value(runtime, "runtimeinfo");
  const c = value(config, "config");
  const f = value(flags, "flags");
  const externalLabels = c?.yaml ? parseExternalLabels(c.yaml) : undefined;
  return {
    ...(b?.version ? { version: b.version } : {}),
    ...(rt?.hostname ? { hostname: rt.hostname } : {}),
    ...(rt?.startTime ? { startTime: rt.startTime.replace(/\.\d+Z$/, "Z") } : {}),
    ...(rt?.storageRetention ? { retention: rt.storageRetention } : {}),
    ...(externalLabels ? { externalLabels } : {}),
    ...(f ? { adminApi: f["web.enable-admin-api"] === "true" } : {}),
    ...(f ? { lifecycleApi: f["web.enable-lifecycle"] === "true" } : {}),
    ...(unavailable.length ? { unavailable } : {}),
  };
};
