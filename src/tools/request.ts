import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { PrometheusClient } from "#/client/prometheus";
import { withNotes, wrap } from "#/tools/util";

/**
 * `/api/v1/` and nothing else: the admin endpoints sit under it but take
 * POST/PUT, which this tool cannot send, and `/-/quit` lives outside it.
 */
const PATH_RE = /^\/api\/v1\/[A-Za-z0-9_\-./%]+$/;

export const registerRequestTools = (server: McpServer, client: PrometheusClient): void => {
  server.registerTool(
    "prometheus_request",
    {
      title: "Prometheus: Request",
      description:
        "Escape hatch: GET any /api/v1 endpoint the other tools do not wrap — " +
        "/api/v1/query_exemplars, /api/v1/targets/metadata, /api/v1/alertmanagers, " +
        "/api/v1/format_query, /api/v1/status/walreplay. The answer is the raw `data` of the " +
        "envelope, unshaped, cut at max_chars. Read-only: only GET is ever sent. Prefer the " +
        "named tools, which shape their output; this one can return megabytes.",
      inputSchema: z.object({
        path: z
          .string()
          .regex(PATH_RE, "The path must start with /api/v1/ and contain no query string or `..`.")
          // `%2e%2e`, `.%2e` and `%2e.` are dot segments too: the URL parser
          // resolves them exactly like `..`, out of /api/v1 and past any prefix.
          .refine((p) => !/(?:\.|%2e){2}/i.test(p), "The path must not contain `..`.")
          .describe('API path, starting with /api/v1/, e.g. "/api/v1/format_query".'),
        params: z
          .record(z.string(), z.union([z.string(), z.array(z.string())]))
          .default({})
          .describe(
            'Query parameters. A repeated parameter is an array: {"match[]": ["up", "process_start_time_seconds"]}.',
          ),
        max_chars: z
          .number()
          .int()
          .min(100)
          .max(200_000)
          .default(20_000)
          .describe(
            "Cut the serialized answer at this many characters (100-200000). Defaults to 20000.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ path, params, max_chars }) =>
      wrap(async () => {
        const res = await client.get(path, params);
        const text = JSON.stringify(res.data);
        if (text === undefined || text.length <= max_chars)
          return withNotes({ data: res.data }, res);
        return withNotes(
          {
            truncated: true,
            chars: text.length,
            note: `Showing the first ${max_chars} of ${text.length} characters of the JSON; narrow the request with params.`,
            data: text.slice(0, max_chars),
          },
          res,
        );
      }),
  );
};
