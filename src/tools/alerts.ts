import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { PrometheusClient } from "#/client/prometheus";
import { countBy, shapeAlert, shapeRule, sortAlerts, type RawGroup } from "#/client/shape";
import { matches, searchArg, withNotes, wrap } from "#/tools/util";

type RawAlert = Parameters<typeof shapeAlert>[0];

export const registerAlertTools = (server: McpServer, client: PrometheusClient): void => {
  server.registerTool(
    "prometheus_list_alerts",
    {
      title: "Prometheus: List Alerts",
      description:
        "List the alerts Prometheus is currently firing or holding as pending, firing first and " +
        "most severe first, with their labels, summary and description, plus counts by state " +
        "and severity. This is Prometheus's own view: silences and inhibitions live in " +
        "Alertmanager and are not applied here, so an alert listed here may not have paged " +
        "anyone. An always-firing `Watchdog` alert is a heartbeat, not a problem.",
      inputSchema: z.object({
        state: z
          .enum(["firing", "pending", "any"])
          .default("any")
          .describe("Only alerts in this state. Defaults to any."),
        severity: z
          .string()
          .optional()
          .describe("Only alerts with this `severity` label, e.g. `critical`."),
        search: searchArg.describe(
          "Case-insensitive substring matched against the alert name, its label values and " +
            "summary, e.g. a namespace.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(50)
          .describe("Maximum alerts to return (1-500). Defaults to 50."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ state, severity, search, limit }) =>
      wrap(async () => {
        const res = await client.get<{ alerts: RawAlert[] }>("/api/v1/alerts");
        const all = res.data.alerts ?? [];
        const found = sortAlerts(
          all.filter(
            (a) =>
              (state === "any" || a.state === state) &&
              (severity === undefined || a.labels.severity === severity) &&
              matches(search, ...Object.values(a.labels), a.annotations?.summary),
          ),
        );
        const kept = found.slice(0, limit);
        return withNotes(
          {
            byState: countBy(all, (a) => a.state),
            bySeverity: countBy(all, (a) => a.labels.severity),
            total: found.length,
            ...(found.length > kept.length ? { truncated: true } : {}),
            alerts: kept.map(shapeAlert),
          },
          res,
        );
      }),
  );

  server.registerTool(
    "prometheus_list_rules",
    {
      title: "Prometheus: List Rules",
      description:
        "List alerting and recording rules with their PromQL, health and state. Use " +
        "health=err to find rules that fail to evaluate (their lastError says why) — a broken " +
        "alert rule never fires, which looks exactly like everything being fine. Use " +
        "type=record to find a recording rule's name before querying it, since a precomputed " +
        "series is far cheaper than recomputing it.",
      inputSchema: z.object({
        type: z
          .enum(["alert", "record", "any"])
          .default("any")
          .describe("Only alerting or only recording rules. Defaults to any."),
        health: z
          .enum(["ok", "err", "unknown", "any"])
          .default("any")
          .describe("Only rules with this evaluation health. err = the last evaluation failed."),
        state: z
          .enum(["firing", "pending", "inactive", "any"])
          .default("any")
          .describe("Only alerting rules in this state. Defaults to any."),
        group: z.string().optional().describe("Only rules in this rule group, by exact name."),
        search: searchArg.describe(
          "Case-insensitive substring matched against rule name, group and query, e.g. a metric name.",
        ),
        include_query: z
          .boolean()
          .default(true)
          .describe(
            "Include each rule's PromQL. false roughly halves the size when only names are needed.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(50)
          .describe("Maximum rules to return (1-1000). Defaults to 50."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ type, health, state, group, search, include_query, limit }) =>
      wrap(async () => {
        const res = await client.get<{ groups: RawGroup[] }>("/api/v1/rules", {
          ...(type !== "any" ? { type } : {}),
          ...(group ? { "rule_group[]": [group] } : {}),
          // Active alerts are prometheus_list_alerts' job; here they would
          // repeat every firing alert's labels inside its rule.
          exclude_alerts: true,
        });
        const all = (res.data.groups ?? []).flatMap((g) =>
          g.rules.map((r) => ({ group: g.name, rule: r })),
        );
        const found = all.filter(
          ({ group: g, rule: r }) =>
            (health === "any" || r.health === health) &&
            (state === "any" || r.state === state) &&
            matches(search, r.name, g, r.query),
        );
        const kept = found.slice(0, limit);
        return withNotes(
          {
            groups: (res.data.groups ?? []).length,
            byHealth: countBy(all, (x) => x.rule.health),
            total: found.length,
            ...(found.length > kept.length ? { truncated: true } : {}),
            rules: kept.map(({ group: g, rule }) => shapeRule(g, rule, include_query)),
          },
          res,
        );
      }),
  );
};
