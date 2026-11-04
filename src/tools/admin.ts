// The admin and lifecycle APIs. Registered only with PROMETHEUS_ALLOW_WRITES,
// and even then they only work when Prometheus itself runs with
// --web.enable-admin-api / --web.enable-lifecycle (prometheus_auth_status
// reports both). Without the flag Prometheus answers an `unavailable` error
// (HTTP 500, "admin APIs disabled") or a 403 ("Lifecycle API is not enabled.").
//
// Deliberately absent: /-/quit (stopping Prometheus is never an agent's call)
// and /api/v1/admin/tsdb/snapshot (writes a full copy of the TSDB to the
// Prometheus volume, which fills a disk sized for one).

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { PrometheusClient } from "#/client/prometheus";
import { parseTime } from "#/client/time";
import type { ToolContext } from "#/tools/index";
import { confirmArg, timeArg, wrap } from "#/tools/util";

export const registerAdminTools = (
  server: McpServer,
  client: PrometheusClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "prometheus_delete_series",
    {
      title: "Prometheus: Delete Series",
      description:
        "Permanently delete the stored samples of every series matching the selectors, within " +
        "an optional time range. Irreversible: there is no undo and no trash. Counts the " +
        "matching series first and refuses if there are more than max_series, so a selector " +
        "that matches more than intended stops here. Preview with prometheus_query " +
        "`count({...})` before calling. Deleted data is only tombstoned until " +
        "prometheus_clean_tombstones runs or compaction gets to it.",
      inputSchema: z.object({
        match: z
          .array(z.string().min(1))
          .min(1)
          .max(20)
          .describe(
            'Series selectors; a series matching any of them is deleted, e.g. ["{job=\\"old-exporter\\"}"]. ' +
              "Selectors only, never `{}` or a bare `.+`.",
          ),
        start: timeArg("Delete samples from this time", "the beginning of the data"),
        end: timeArg("Delete samples up to this time", "now"),
        max_series: z
          .number()
          .int()
          .min(1)
          .max(1_000_000)
          .default(1000)
          .describe(
            "Refuse if the selectors match more series than this (1-1000000). Defaults to 1000. " +
              "Raise it only after checking the count.",
          ),
        confirm: confirmArg,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ match, start, end, max_series }) =>
      wrap(async () => {
        const now = ctx.now();
        const range = {
          ...(start !== undefined ? { start: parseTime(start, now) } : {}),
          ...(end !== undefined ? { end: parseTime(end, now) } : {}),
        };
        const found = await client.read<unknown[]>("/api/v1/series", {
          "match[]": match,
          ...range,
          limit: max_series + 1,
        });
        const count = found.data.length;
        if (count > max_series) {
          throw new Error(
            `The selectors match more than ${max_series} series; nothing was deleted. Check them ` +
              `with prometheus_query count(...), then raise max_series if that is really intended.`,
          );
        }
        if (count === 0) return { deleted: 0, note: "No series matched; nothing was deleted." };
        await client.request("POST", "/api/v1/admin/tsdb/delete_series", {
          form: { "match[]": match, ...range },
        });
        return {
          deleted: count,
          note: "Tombstoned. Disk space is reclaimed by prometheus_clean_tombstones or the next compaction.",
        };
      }),
  );

  server.registerTool(
    "prometheus_clean_tombstones",
    {
      title: "Prometheus: Clean Tombstones",
      description:
        "Rewrite the TSDB blocks to drop data deleted by prometheus_delete_series and free its " +
        "disk space. Makes those deletions final, and causes heavy disk I/O on Prometheus " +
        "while it runs. Not needed for deleted data to stop appearing in queries.",
      inputSchema: z.object({ confirm: confirmArg }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async () =>
      wrap(async () => {
        await client.request("POST", "/api/v1/admin/tsdb/clean_tombstones");
        return { cleaned: true };
      }),
  );

  server.registerTool(
    "prometheus_reload_config",
    {
      title: "Prometheus: Reload Config",
      description:
        "Ask Prometheus to reload its configuration and rule files from disk. Needs " +
        "--web.enable-lifecycle. A config that fails to load leaves the old one running, so " +
        "check prometheus_auth_status or the reload error. Under prometheus-operator this is " +
        "done automatically by its config-reloader sidecar, so it is rarely needed there.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async () =>
      wrap(async () => {
        await client.request("POST", "/-/reload");
        return { reloaded: true };
      }),
  );
};
