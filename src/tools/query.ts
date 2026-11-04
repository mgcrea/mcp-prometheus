import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { PrometheusClient } from "#/client/prometheus";
import { shapeInstant, shapeRange, type QueryData } from "#/client/shape";
import { autoStep, isoTime, parseDuration, parseTime, TimeArgError } from "#/client/time";
import type { ToolContext } from "#/tools/index";
import { precisionArg, queryArg, timeArg, withNotes, wrap } from "#/tools/util";

/** Prometheus refuses more than 11,000 points per series; far fewer is readable. */
const MAX_POINTS = 1000;
const TARGET_POINTS = 60;

/**
 * A link to the same query in the Prometheus UI, for the human reading along.
 * `/graph` with `g0.*` params is understood by the 2.x UI and redirected by
 * the 3.x one.
 */
const uiLink = (ctx: ToolContext, params: Record<string, string>): { link?: string } => {
  if (!ctx.config.uiLinks || !ctx.config.url) return {};
  return { link: `${ctx.config.url.replace(/\/+$/, "")}/graph?${new URLSearchParams(params)}` };
};

export const registerQueryTools = (
  server: McpServer,
  client: PrometheusClient,
  ctx: ToolContext,
): void => {
  const timeout = `${ctx.config.timeoutSeconds}s`;

  server.registerTool(
    "prometheus_query",
    {
      title: "Prometheus: Query",
      description:
        "Evaluate a PromQL expression at one instant — the current value of something, or a " +
        "total/average over a window written into the expression (`increase(x[24h])`, " +
        "`avg_over_time(x[1h])`). This is the right tool for almost every question; use " +
        "prometheus_query_range only when the shape over time matters. Labels shared by every " +
        "series are returned once as `common_labels`. Upstream order is kept, so sort_desc() " +
        "and topk() rank the result; past `limit` the rest is cut and `truncated` is set.",
      inputSchema: z.object({
        query: queryArg,
        time: timeArg("Evaluation time", "now"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .default(100)
          .describe(
            "Maximum series to return (1-2000). Defaults to 100. To see the largest, write " +
              "topk(10, ...) into the query instead of raising this.",
          ),
        precision: precisionArg,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, time, limit, precision }) =>
      wrap(async () => {
        const at = time !== undefined ? parseTime(time, ctx.now()) : undefined;
        const res = await client.read<QueryData>("/api/v1/query", { query, time: at, timeout });
        return withNotes(
          {
            ...shapeInstant(res.data, { limit, precision }),
            ...uiLink(ctx, { "g0.expr": query, "g0.tab": "1" }),
          },
          res,
        );
      }),
  );

  server.registerTool(
    "prometheus_query_range",
    {
      title: "Prometheus: Query Range",
      description:
        "Evaluate a PromQL expression over a time range, for how something changed: a spike, " +
        "a trend, when it started. Each series comes back with stats (min, max, avg, last) and, " +
        "with view=values, one value per step on a shared grid given by start and step (null " +
        "where there was no sample) — no per-point timestamps. The step is picked for about 60 " +
        "points unless given. Many series are expensive: aggregate in the query (sum by), or " +
        "use view=stats with sort=max to find the outliers first.",
      inputSchema: z.object({
        query: queryArg,
        start: timeArg("Range start", "an hour before end (now-1h when end is not given)"),
        end: timeArg("Range end", "now"),
        step: z
          .string()
          .optional()
          .describe(
            "Resolution, as a duration (30s, 5m, 1h) or seconds. Defaults to a round step " +
              "giving about 60 points. Each series costs one value per step.",
          ),
        view: z
          .enum(["values", "stats"])
          .default("values")
          .describe(
            "values: stats plus the value at every step. stats: min/max/avg/last only, about " +
              "a tenth of the size — use it to survey many series before plotting a few.",
          ),
        sort: z
          .enum(["labels", "max", "avg", "last"])
          .default("labels")
          .describe(
            "Order of series, applied before `limit` cuts: labels keeps Prometheus's order; " +
              "max/avg/last rank highest first, so a cut keeps the biggest.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .default(20)
          .describe("Maximum series to return (1-500). Defaults to 20."),
        precision: precisionArg,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, start, end, step, view, sort, limit, precision }) =>
      wrap(async () => {
        const now = ctx.now();
        const endAt = end !== undefined ? parseTime(end, now) : now;
        let startAt = start !== undefined ? parseTime(start, now) : endAt - 3600;
        if (startAt >= endAt) throw new TimeArgError("start must be before end.");

        let stepSeconds: number;
        if (step !== undefined) {
          const parsed = parseDuration(step);
          if (parsed === undefined || parsed <= 0) {
            throw new TimeArgError(
              `Cannot read step "${step}"; use a duration like 30s, 5m or 1h.`,
            );
          }
          stepSeconds = parsed;
        } else {
          stepSeconds = autoStep(endAt - startAt, TARGET_POINTS);
        }
        // Align to the step, so points land on round times (12:05, 12:10) and
        // the same query asked twice evaluates the same instants.
        if (Number.isInteger(stepSeconds))
          startAt = Math.floor(startAt / stepSeconds) * stepSeconds;
        const points = Math.floor((endAt - startAt) / stepSeconds) + 1;
        if (points > MAX_POINTS) {
          throw new TimeArgError(
            `${points} points per series is too many (max ${MAX_POINTS}); raise step to at ` +
              `least ${Math.ceil((endAt - startAt) / (MAX_POINTS - 1))}s or shorten the range.`,
          );
        }
        const res = await client.read<QueryData>("/api/v1/query_range", {
          query,
          start: startAt,
          end: endAt,
          step: stepSeconds,
          timeout,
        });
        if (res.data.resultType !== "matrix") {
          throw new Error(`Expected a matrix from query_range, got ${res.data.resultType}.`);
        }
        return withNotes(
          {
            ...shapeRange(res.data, {
              start: startAt,
              end: endAt,
              step: stepSeconds,
              limit,
              precision,
              sort,
              view,
            }),
            ...uiLink(ctx, {
              "g0.expr": query,
              "g0.tab": "0",
              "g0.range_input": `${Math.round(endAt - startAt)}s`,
              "g0.end_input": isoTime(endAt),
              "g0.step_input": String(stepSeconds),
            }),
          },
          res,
        );
      }),
  );
};
