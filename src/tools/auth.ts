import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { authMode, setupInstructions } from "#/config";
import type { ToolContext } from "#/tools/index";
import { describeError, wrap } from "#/tools/util";

/**
 * Registered first and unconditionally, so an unconfigured server is still a
 * useful one rather than a connection that closes.
 */
export const registerAuthTools = (server: McpServer, ctx: ToolContext): void => {
  server.registerTool(
    "prometheus_auth_status",
    {
      title: "Prometheus: Auth Status",
      description:
        "Report which Prometheus this server talks to and whether it answers: the URL, auth " +
        "mode, Prometheus version, hostname, external labels and retention, and whether the " +
        "admin API is enabled. When the server is not configured, says exactly what to set. " +
        "Call this first when a tool you expected is missing, and before trusting numbers " +
        "from an instance you have not checked — kube-prometheus-stack installs look alike " +
        "on every cluster, so the URL host is often the only tell.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () =>
      wrap(async () => {
        const { config } = ctx;
        const base = {
          configured: ctx.hasCredentials,
          ...(config.url ? { url: config.url } : {}),
          auth: authMode(config),
          // Names only: a header is as likely as not to carry a secret.
          ...(Object.keys(config.headers).length ? { headers: Object.keys(config.headers) } : {}),
          writes: ctx.allowWrites ? "enabled" : "disabled",
          ...(config.warnings.length ? { warnings: config.warnings } : {}),
        };
        if (!ctx.hasCredentials) return { ...base, setup: setupInstructions(config) };
        try {
          return { ...base, reachable: true, prometheus: await ctx.identity() };
        } catch (err) {
          // Unreachable is an answer, not a failure of this tool.
          return { ...base, reachable: false, ...describeError(err) };
        }
      }),
  );
};
