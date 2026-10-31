import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { PrometheusClient } from "#/client/prometheus";
import { shapeTarget, shapeTsdb, type RawTarget } from "#/client/shape";
import { matches, searchArg, withNotes, wrap } from "#/tools/util";

type PoolCount = { pool: string; up: number; down: number; unknown: number };

type HealthFilter = "unhealthy" | "up" | "down" | "unknown" | "any";

/** Anything that is not up or down (`unknown`: not scraped yet) counts as unhealthy. */
const healthMatches = (filter: HealthFilter, health: string): boolean => {
  if (filter === "any") return true;
  if (filter === "unhealthy") return health !== "up";
  if (filter === "unknown") return health !== "up" && health !== "down";
  return health === filter;
};

export const registerTargetTools = (server: McpServer, client: PrometheusClient): void => {
  server.registerTool(
    "prometheus_list_targets",
    {
      title: "Prometheus: List Targets",
      description:
        "Scrape health: what Prometheus is failing to collect, and why. Always returns totals " +
        "and every scrape pool with an unhealthy target; then lists targets, by default only " +
        "the unhealthy ones with their lastError (a 404 is usually a wrong metrics path or " +
        "port, a timeout a slow exporter, connection refused a pod not listening). A target " +
        "that is down means its metrics stop — queries over it go quiet rather than erroring. " +
        "Only active targets: the dropped ones (filtered out by relabeling) run to megabytes " +
        "and are never fetched.",
      inputSchema: z.object({
        health: z
          .enum(["unhealthy", "up", "down", "unknown", "any"])
          .default("unhealthy")
          .describe(
            "Which targets to list. unhealthy (the default) = down or unknown; the totals " +
              "always count all of them.",
          ),
        scrape_pool: z
          .string()
          .optional()
          .describe(
            "Only this scrape pool, by exact name, e.g. `serviceMonitor/monitoring/node-exporter/0`. " +
              "Filtered by Prometheus, so it is also the cheap way to inspect one big pool.",
          ),
        search: searchArg.describe(
          "Case-insensitive substring matched against pool, instance, job and label values, " +
            "e.g. a namespace.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(50)
          .describe("Maximum targets to list (1-1000). Defaults to 50."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ health, scrape_pool, search, limit }) =>
      wrap(async () => {
        const res = await client.get<{ activeTargets: RawTarget[] }>("/api/v1/targets", {
          state: "active",
          ...(scrape_pool ? { scrapePool: scrape_pool } : {}),
        });
        const all = (res.data.activeTargets ?? []).filter((t) =>
          matches(search, t.scrapePool, ...Object.values(t.labels)),
        );

        const pools = new Map<string, PoolCount>();
        for (const t of all) {
          let p = pools.get(t.scrapePool);
          if (!p) pools.set(t.scrapePool, (p = { pool: t.scrapePool, up: 0, down: 0, unknown: 0 }));
          if (t.health === "up") p.up += 1;
          else if (t.health === "down") p.down += 1;
          else p.unknown += 1;
        }
        const totals = { up: 0, down: 0, unknown: 0 };
        for (const p of pools.values()) {
          totals.up += p.up;
          totals.down += p.down;
          totals.unknown += p.unknown;
        }

        const found = all.filter((t) => healthMatches(health, t.health));
        const kept = found.slice(0, limit);
        return withNotes(
          {
            totals: { ...totals, pools: pools.size },
            unhealthyPools: [...pools.values()]
              .filter((p) => p.down + p.unknown > 0)
              .map(({ pool, up, down, unknown }) => ({
                pool,
                up,
                ...(down ? { down } : {}),
                ...(unknown ? { unknown } : {}),
              })),
            total: found.length,
            ...(found.length > kept.length ? { truncated: true } : {}),
            targets: kept.map(shapeTarget),
          },
          res,
        );
      }),
  );

  server.registerTool(
    "prometheus_get_tsdb_status",
    {
      title: "Prometheus: Get TSDB Status",
      description:
        "Cardinality: how many series the head block holds, and which metrics, labels and " +
        "label pairs account for most of them and of the memory. Use it to explain a slow or " +
        "memory-hungry Prometheus, or before grouping by a label that might have thousands of " +
        "values. Covers the head block only (the last ~2-3 hours), not the full retention.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(10)
          .describe("Entries in each top-N list (1-100). Defaults to 10."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) =>
      wrap(async () => {
        const res = await client.get<Record<string, unknown>>("/api/v1/status/tsdb", { limit });
        return withNotes(shapeTsdb(res.data), res);
      }),
  );
};
