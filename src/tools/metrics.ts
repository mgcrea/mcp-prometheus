import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { PrometheusClient } from "#/client/prometheus";
import {
  baseMetricName,
  SERIES_SUFFIXES,
  shapeMetadata,
  type Labels,
  type MetadataEntry,
} from "#/client/shape";
import { parseTime } from "#/client/time";
import type { ToolContext } from "#/tools/index";
import { matches, searchArg, selectorArg, timeArg, withNotes, wrap } from "#/tools/util";

/**
 * The label APIs default to the whole TSDB (180 days on a long-retention
 * install), so "which namespaces exist" would include every namespace that
 * ever did. The last hour is what people mean by "exist".
 */
const DEFAULT_WINDOW_SECONDS = 3600;

const METRIC_NAME_LABEL = "__name__";

const windowArgs = {
  start: timeArg(
    "Only consider series with samples after this",
    "an hour before end (now-1h when end is not given), i.e. series that exist now. Pass " +
      "now-30d to include ones that have since gone away",
  ),
  end: timeArg("Only consider series with samples before this", "now"),
};

/** A metric name as a selector, escaped for a PromQL string. */
const nameSelector = (names: string[]): string =>
  names.length === 1
    ? `{__name__="${names[0]}"}`
    : `{__name__=~"${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\\\$&")).join("|")}"}`;

const metricNameArg = z
  .string()
  .regex(
    /^[a-zA-Z_:][a-zA-Z0-9_:.]*$/,
    "A metric name is letters, digits, _ and : — no braces or labels.",
  )
  .describe(
    "A metric name, e.g. `http_requests_total`. For a histogram or summary, the base name " +
      "(`http_request_duration_seconds`) covers its _bucket, _count and _sum series.",
  );

export const registerMetricTools = (
  server: McpServer,
  client: PrometheusClient,
  ctx: ToolContext,
): void => {
  const window = (start: string | undefined, end: string | undefined) => {
    const now = ctx.now();
    const endAt = end !== undefined ? parseTime(end, now) : now;
    // The default hour ends at `end`, as in prometheus_query_range: with a past
    // `end` alone, now-1h would start the window after it ends.
    return {
      start: start !== undefined ? parseTime(start, now) : endAt - DEFAULT_WINDOW_SECONDS,
      end: endAt,
    };
  };

  server.registerTool(
    "prometheus_list_metrics",
    {
      title: "Prometheus: List Metrics",
      description:
        "Find metric names, with their type (counter, gauge, histogram, summary) and help text. " +
        "`search` matches the name or the help text, so `disk` finds node_filesystem_avail_bytes " +
        "by its description. Use this before writing a query against a metric you have not " +
        "seen, then prometheus_describe_metric for its labels. Counters need rate() or " +
        "increase(); summing a raw counter is the most common PromQL mistake.",
      inputSchema: z.object({
        search: searchArg,
        match: selectorArg,
        ...windowArgs,
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .default(100)
          .describe("Maximum metrics to return (1-1000). Defaults to 100."),
        metadata: z
          .boolean()
          .default(true)
          .describe(
            "Include type and help per metric. false returns bare names, about a fifth the size.",
          ),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ search, match, start, end, limit, metadata }) =>
      wrap(async () => {
        const w = window(start, end);
        const [names, meta] = await Promise.all([
          client.read<string[]>("/api/v1/label/__name__/values", {
            ...w,
            ...(match ? { "match[]": [match] } : {}),
          }),
          metadata || search
            ? ctx.metadata()
            : Promise.resolve({} as Record<string, MetadataEntry[]>),
        ]);
        const metaFor = (name: string) => meta[name] ?? meta[baseMetricName(name)];
        const found = (names.data ?? []).filter((name) =>
          matches(search, name, metaFor(name)?.[0]?.help),
        );
        const kept = found.slice(0, limit);
        return withNotes(
          {
            total: found.length,
            ...(found.length > kept.length ? { truncated: true } : {}),
            metrics: metadata
              ? kept.map((name) => ({ name, ...shapeMetadata(metaFor(name)) }))
              : kept,
          },
          names,
        );
      }),
  );

  server.registerTool(
    "prometheus_describe_metric",
    {
      title: "Prometheus: Describe Metric",
      description:
        "Everything needed to query one metric: type, help, unit, how many series it has, and " +
        "each label with its number of distinct values and examples. Read this before writing " +
        "a selector — it shows which labels exist to filter and group by, and whether a label " +
        "is high-cardinality (pod, uid) and so a bad thing to group by.",
      inputSchema: z.object({
        metric: metricNameArg,
        ...windowArgs,
        examples: z
          .number()
          .int()
          .min(0)
          .max(50)
          .default(8)
          .describe("Example values to show per label (0-50). Defaults to 8."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ metric, start, end, examples }) =>
      wrap(async () => {
        const w = window(start, end);
        const base = baseMetricName(metric);
        const candidates = [...new Set([metric, ...SERIES_SUFFIXES.map((s) => metric + s)])];
        const sampleLimit = 5000;
        const [meta, counts, sample] = await Promise.all([
          // Cached and keyed both ways: the classic text format types a counter as
          // `foo_total`, OpenMetrics as `foo`, and one install mixes both.
          ctx.metadata(),
          client.read<{
            resultType: "vector";
            result: { metric: Labels; value: [number, string] }[];
          }>("/api/v1/query", {
            query: `count by (__name__) (${nameSelector(candidates)})`,
            time: w.end,
            timeout: `${ctx.config.timeoutSeconds}s`,
          }),
          client.read<Labels[]>("/api/v1/series", {
            "match[]": [nameSelector(candidates)],
            ...w,
            limit: sampleLimit,
          }),
        ]);

        const seriesCounts = Object.fromEntries(
          counts.data.result
            .map((r) => [r.metric[METRIC_NAME_LABEL] as string, Number(r.value[1])] as const)
            .toSorted((a, b) => a[0].localeCompare(b[0])),
        );
        const series = sample.data ?? [];
        const values = new Map<string, Set<string>>();
        for (const s of series) {
          for (const [k, v] of Object.entries(s)) {
            if (k === METRIC_NAME_LABEL) continue;
            let set = values.get(k);
            if (!set) values.set(k, (set = new Set()));
            set.add(v);
          }
        }
        // Labels that only some series carry are worth knowing about: filtering
        // on one silently drops every series without it.
        const labels = Object.fromEntries(
          [...values.entries()]
            .toSorted((a, b) => a[0].localeCompare(b[0]))
            .map(([k, set]) => {
              const present = series.filter((s) => k in s).length;
              return [
                k,
                {
                  values: set.size,
                  ...(present < series.length ? { onSeries: present } : {}),
                  ...(examples > 0 ? { examples: [...set].slice(0, examples) } : {}),
                },
              ];
            }),
        );

        const entry = meta[metric] ?? meta[base];
        if (series.length === 0 && entry === undefined) {
          return {
            metric,
            found: false,
            hint:
              "No series and no metadata under this name in the window. Find the right name with " +
              "prometheus_list_metrics (search), or widen start.",
          };
        }
        return {
          metric,
          ...shapeMetadata(entry),
          // Two different counts, labelled so they do not read as a contradiction:
          // `series` is live at `end`, while the label breakdown covers every
          // series seen in the window, including pods that churned within it.
          series: seriesCounts,
          labelsFrom:
            series.length >= sampleLimit
              ? `a sample of ${series.length} series seen in the window`
              : `${series.length} series seen in the window`,
          labels,
        };
      }),
  );

  server.registerTool(
    "prometheus_list_labels",
    {
      title: "Prometheus: List Labels",
      description:
        "List label names, across everything or only on series matching a selector. To see " +
        "one metric's labels with their values, prometheus_describe_metric is more useful.",
      inputSchema: z.object({
        match: selectorArg,
        search: searchArg,
        ...windowArgs,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ match, search, start, end }) =>
      wrap(async () => {
        const res = await client.read<string[]>("/api/v1/labels", {
          ...window(start, end),
          ...(match ? { "match[]": [match] } : {}),
        });
        const labels = (res.data ?? []).filter((l) => matches(search, l));
        return withNotes({ total: labels.length, labels }, res);
      }),
  );

  server.registerTool(
    "prometheus_list_label_values",
    {
      title: "Prometheus: List Label Values",
      description:
        "List the values one label takes — every namespace, job or instance — optionally only " +
        "on series matching a selector (e.g. the pods of one deployment). Use it to get exact " +
        "values right before filtering on them, instead of guessing at a regex.",
      inputSchema: z.object({
        label: z
          .string()
          .min(1)
          .describe("Label name, e.g. `namespace`, `job`, or `__name__` for metric names."),
        match: selectorArg,
        search: searchArg,
        ...windowArgs,
        limit: z
          .number()
          .int()
          .min(1)
          .max(5000)
          .default(200)
          .describe("Maximum values to return (1-5000). Defaults to 200."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ label, match, search, start, end, limit }) =>
      wrap(async () => {
        const res = await client.read<string[]>(
          `/api/v1/label/${encodeURIComponent(label)}/values`,
          { ...window(start, end), ...(match ? { "match[]": [match] } : {}) },
        );
        const found = (res.data ?? []).filter((v) => matches(search, v));
        const kept = found.slice(0, limit);
        return withNotes(
          {
            label,
            total: found.length,
            ...(found.length > kept.length ? { truncated: true } : {}),
            values: kept,
          },
          res,
        );
      }),
  );
};
