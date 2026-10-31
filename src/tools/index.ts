import type { McpServer } from "@modelcontextprotocol/server";

import { fetchIdentity, type Identity } from "#/client/identity";
import type { PrometheusClient } from "#/client/prometheus";
import type { MetadataEntry } from "#/client/shape";
import type { Config } from "#/config";
import { registerAdminTools } from "#/tools/admin";
import { registerAlertTools } from "#/tools/alerts";
import { registerAuthTools } from "#/tools/auth";
import { registerMetricTools } from "#/tools/metrics";
import { registerQueryTools } from "#/tools/query";
import { registerRequestTools } from "#/tools/request";
import { registerTargetTools } from "#/tools/targets";

export type ToolContext = {
  config: Config;
  /** Register the mutating tools too. Off by default — see PROMETHEUS_ALLOW_WRITES. */
  allowWrites: boolean;
  hasCredentials: boolean;
  /** Who answered, memoized after the first success. */
  identity: () => Promise<Identity>;
  /** The whole metadata table, cached briefly: it is ~400 KB and changes on deploys, not queries. */
  metadata: () => Promise<Record<string, MetadataEntry[]>>;
  /** Seconds since the epoch; injectable so tests can pin relative times. */
  now: () => number;
};

const METADATA_TTL_MS = 5 * 60 * 1000;

export const createToolContext = (
  client: PrometheusClient,
  config: Config,
  hasCredentials: boolean,
  now: () => number = () => Date.now() / 1000,
): ToolContext => {
  let identity: Promise<Identity> | undefined;
  let metadata: { at: number; value: Promise<Record<string, MetadataEntry[]>> } | undefined;
  return {
    config,
    allowWrites: config.allowWrites,
    hasCredentials,
    now,
    identity: () => {
      // A failure is not cached: the next call may find the VPN up.
      identity ??= fetchIdentity(client).catch((err: unknown) => {
        identity = undefined;
        throw err;
      });
      return identity;
    },
    metadata: () => {
      if (!metadata || Date.now() - metadata.at > METADATA_TTL_MS) {
        const value = client
          // One entry per metric: the rest are almost always the same help text
          // reworded by another exporter, and they triple the payload.
          .get<Record<string, MetadataEntry[]>>("/api/v1/metadata", { limit_per_metric: 1 })
          .then((r) => r.data ?? {});
        value.catch(() => {
          metadata = undefined;
        });
        metadata = { at: Date.now(), value };
      }
      return metadata.value;
    },
  };
};

/**
 * Register the tools. Read tools are always registered; write tools are only
 * registered when `allowWrites` is set, so with the flag off they are not merely
 * refused — they are invisible, and cannot be called at all.
 */
export const registerTools = (
  server: McpServer,
  client: PrometheusClient,
  ctx: ToolContext,
): void => {
  // Always available: needs no credentials, so an unconfigured server can still
  // explain itself instead of closing the connection.
  registerAuthTools(server, ctx);

  if (!ctx.hasCredentials) return;

  registerQueryTools(server, client, ctx);
  registerMetricTools(server, client, ctx);
  registerAlertTools(server, client);
  registerTargetTools(server, client);
  registerRequestTools(server, client);

  // The admin API deletes stored data. With the flag off these do not exist.
  if (ctx.allowWrites) registerAdminTools(server, client, ctx);
};
