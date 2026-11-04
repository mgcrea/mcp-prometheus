import { describe, expect, it } from "vitest";

import { BASE_ENV, connect, jsonResponse, NOW, routes, success } from "#test/helpers";

const READ_TOOLS = [
  "prometheus_auth_status",
  "prometheus_describe_metric",
  "prometheus_get_tsdb_status",
  "prometheus_list_alerts",
  "prometheus_list_label_values",
  "prometheus_list_labels",
  "prometheus_list_metrics",
  "prometheus_list_rules",
  "prometheus_list_targets",
  "prometheus_query",
  "prometheus_query_range",
  "prometheus_request",
];
const WRITE_TOOLS = [
  "prometheus_clean_tombstones",
  "prometheus_delete_series",
  "prometheus_reload_config",
];

const allTools = async () =>
  (await (await connect({ ...BASE_ENV, PROMETHEUS_ALLOW_WRITES: "1" })).client.listTools()).tools;

const matrix = (step: number, start: number) => ({
  resultType: "matrix",
  result: [
    {
      metric: { namespace: "a", cluster: "eu" },
      values: [
        [start, "1"],
        // start + step missing: a gap
        [start + 2 * step, "3"],
      ],
    },
    {
      metric: { namespace: "b", cluster: "eu" },
      values: [
        [start, "10"],
        [start + step, "20"],
        [start + 2 * step, "5"],
      ],
    },
  ],
});

const target = (instance: string, health: string, pool = "p1") => ({
  scrapePool: pool,
  scrapeUrl: `http://${instance}/metrics`,
  labels: { instance, job: "j" },
  discoveredLabels: { __meta_kubernetes_pod_uid: "x".repeat(500) },
  health,
  lastError: health === "up" ? "" : "server returned HTTP status 404 Not Found",
  lastScrape: "2026-01-31T11:59:58.123456789Z",
  lastScrapeDuration: 0.0123,
});

describe("with no credentials configured", () => {
  // The regression that produces "MCP error -32000: Connection closed": a server
  // that exits on startup takes the credential-free tools with it and leaves no
  // way to discover what to configure.
  it("still connects, and serves the tools that need no credentials", async () => {
    const names = await (await connect({})).toolNames();
    expect(names).toEqual(["prometheus_auth_status"]);
  });

  it("answers prometheus_auth_status as a setup guide", async () => {
    const res = await (await connect({})).call("prometheus_auth_status");
    expect(res.configured).toBe(false);
    expect((res.setup as string[]).join(" ")).toContain("PROMETHEUS_URL");
  });

  it("treats a configuration contradiction like a missing one", async () => {
    const h = await connect({
      ...BASE_ENV,
      PROMETHEUS_TOKEN: "t",
      PROMETHEUS_USERNAME: "u",
      PROMETHEUS_PASSWORD: "p",
    });
    expect(await h.toolNames()).toEqual(["prometheus_auth_status"]);
  });
});

describe("tool registration matrix", () => {
  it("registers exactly the read tools when writes are off", async () => {
    expect(await (await connect()).toolNames()).toEqual(READ_TOOLS);
  });

  it("adds exactly the admin tools when writes are on, and removes nothing", async () => {
    const names = await (await connect({ ...BASE_ENV, PROMETHEUS_ALLOW_WRITES: "1" })).toolNames();
    expect(names).toEqual([...READ_TOOLS, ...WRITE_TOOLS].toSorted());
  });
});

/**
 * The contract every tool owes the model, enforced mechanically. A missing
 * `.describe()` is invisible in review and at runtime, and simply makes the
 * model guess.
 */
describe("tool contract", () => {
  it("gives every tool a service-prefixed title", async () => {
    for (const tool of await allTools()) expect(tool.title, tool.name).toMatch(/^Prometheus: /);
  });

  it("describes every input field", async () => {
    for (const tool of await allTools()) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [field, schema] of Object.entries(props)) {
        expect(schema.description, `${tool.name}.${field}`).toBeTruthy();
      }
    }
  });

  it("annotates every tool, and marks the irreversible ones destructive", async () => {
    for (const tool of await allTools()) {
      expect(tool.annotations, tool.name).toBeDefined();
      if (READ_TOOLS.includes(tool.name))
        expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
    const byName = Object.fromEntries((await allTools()).map((t) => [t.name, t]));
    expect(byName.prometheus_delete_series?.annotations?.destructiveHint).toBe(true);
    expect(byName.prometheus_clean_tombstones?.annotations?.destructiveHint).toBe(true);
  });
});

describe("auth", () => {
  const identity = {
    "/api/v1/status/buildinfo": { version: "3.15.1" },
    "/api/v1/status/runtimeinfo": { hostname: "prom-0", storageRetention: "15d" },
    "/api/v1/status/config": { yaml: "global:\n  external_labels:\n    cluster: eu-1\n" },
    "/api/v1/status/flags": { "web.enable-admin-api": "false", "web.enable-lifecycle": "true" },
  };

  it("names the instance that answered", async () => {
    const res = await (await connect(BASE_ENV, routes(identity))).call("prometheus_auth_status");
    expect(res).toMatchObject({
      configured: true,
      reachable: true,
      auth: "none",
      prometheus: {
        version: "3.15.1",
        hostname: "prom-0",
        externalLabels: { cluster: "eu-1" },
        adminApi: false,
        lifecycleApi: true,
      },
    });
  });

  it("reports an unreachable server as data, with the remedy", async () => {
    const fetchMock = routes(
      Object.fromEntries(
        Object.keys(identity).map((p) => [p, new Response("nope", { status: 401 })]),
      ),
    );
    const res = await (await connect(BASE_ENV, fetchMock)).call("prometheus_auth_status");
    expect(res.isToolError).toBe(false);
    expect(res.reachable).toBe(false);
    expect(res.status).toBe(401);
    expect(res.remedy).toMatch(/PROMETHEUS_USERNAME/);
  });

  it("drops a proxy's HTML error page, which says nothing the status does not", async () => {
    const fetchMock = routes({
      "/api/v1/query": new Response("<html><h1>401 Authorization Required</h1></html>", {
        status: 401,
      }),
    });
    const res = await (
      await connect(BASE_ENV, fetchMock)
    ).call("prometheus_query", { query: "up" });
    expect(res.status).toBe(401);
    expect(res.details).toBeUndefined();
  });

  it("reports an unreadable tuning value as a warning, with every tool still registered", async () => {
    const h = await connect({ ...BASE_ENV, PROMETHEUS_TIMEOUT: "soon" }, routes(identity));
    expect(await h.toolNames()).toEqual(READ_TOOLS);
    const res = await h.call("prometheus_auth_status");
    expect(res.configured).toBe(true);
    expect(res.warnings).toEqual([expect.stringMatching(/^PROMETHEUS_TIMEOUT="soon"/)]);
  });

  it("treats a login page answering 200 as unreachable, not as an answer", async () => {
    // An SSO proxy (oauth2-proxy, Cloudflare Access, ingress auth-signin)
    // redirects to its sign-in page, which fetch follows to a 200.
    const login = new Response("<!doctype html><html><title>Sign in</title></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
    const fetchMock = routes(
      Object.fromEntries(
        [...Object.keys(identity), "/api/v1/query"].map((p) => [p, login.clone()]),
      ),
    );
    const h = await connect(BASE_ENV, fetchMock);

    const status = await h.call("prometheus_auth_status");
    expect(status.reachable).toBe(false);
    expect(status.remedy).toMatch(/login page/);

    const res = await h.call("prometheus_query", { query: "up" });
    expect(res.isToolError).toBe(true);
    expect(res.error).toMatch(/HTML/);
    expect(res.remedy).toMatch(/login page/);
  });

  it("lists header names but never their values", async () => {
    const h = await connect(
      { ...BASE_ENV, PROMETHEUS_HEADERS: '{"X-Scope-OrgID":"secret-tenant"}' },
      routes(identity),
    );
    const res = await h.call("prometheus_auth_status");
    expect(res.headers).toEqual(["X-Scope-OrgID"]);
    expect(JSON.stringify(res)).not.toContain("secret-tenant");
  });

  it("sends basic auth, bearer auth and extra headers", async () => {
    const vector = { "/api/v1/query": { resultType: "vector", result: [] } };
    const basic = await connect(
      { ...BASE_ENV, PROMETHEUS_USERNAME: "u", PROMETHEUS_PASSWORD: "p" },
      routes(vector),
    );
    await basic.call("prometheus_query", { query: "up" });
    expect(basic.headersAt(0).Authorization).toBe(`Basic ${Buffer.from("u:p").toString("base64")}`);

    const bearer = await connect(
      { ...BASE_ENV, PROMETHEUS_TOKEN: "tok", PROMETHEUS_HEADERS: '{"X-Scope-OrgID":"t1"}' },
      routes(vector),
    );
    await bearer.call("prometheus_query", { query: "up" });
    expect(bearer.headersAt(0)).toMatchObject({
      Authorization: "Bearer tok",
      "X-Scope-OrgID": "t1",
    });
  });
});

describe("prometheus_query", () => {
  const upVector = {
    resultType: "vector",
    result: [
      { metric: { __name__: "up", job: "node", instance: "a:9100" }, value: [NOW, "1"] },
      { metric: { __name__: "up", job: "node", instance: "b:9100" }, value: [NOW, "0"] },
      { metric: { __name__: "up", job: "node", instance: "c:9100" }, value: [NOW, "1"] },
    ],
  };

  it("hoists shared labels, keeps upstream order and says when it cut", async () => {
    const h = await connect(BASE_ENV, routes({ "/api/v1/query": upVector }));
    const res = await h.call("prometheus_query", { query: "up", limit: 2 });
    expect(res).toMatchObject({
      resultType: "vector",
      time: "2026-01-31T12:00:00Z",
      total: 3,
      truncated: true,
      common_labels: { __name__: "up", job: "node" },
      series: [
        { labels: { instance: "a:9100" }, value: 1 },
        { labels: { instance: "b:9100" }, value: 0 },
      ],
    });
  });

  it("resolves a relative time and passes the server's timeout", async () => {
    const h = await connect(BASE_ENV, routes({ "/api/v1/query": upVector }));
    await h.call("prometheus_query", { query: "up", time: "now-1h" });
    const url = h.urls()[0] as URL;
    expect(url.searchParams.get("time")).toBe(String(NOW - 3600));
    expect(url.searchParams.get("timeout")).toBe("30s");
  });

  it("carries Prometheus's warnings and infos through", async () => {
    const fetchMock = routes({
      "/api/v1/query": success(upVector, { infos: ["PromQL info: metric might not be a counter"] }),
    });
    const res = await (
      await connect(BASE_ENV, fetchMock)
    ).call("prometheus_query", { query: "rate(x[5m])" });
    expect(res.infos).toEqual(["PromQL info: metric might not be a counter"]);
  });

  it("returns a scalar as a value", async () => {
    const fetchMock = routes({
      "/api/v1/query": { resultType: "scalar", result: [NOW, "0.333333333"] },
    });
    const res = await (
      await connect(BASE_ENV, fetchMock)
    ).call("prometheus_query", { query: "scalar(x)" });
    expect(res).toMatchObject({ resultType: "scalar", value: 0.3333 });
  });

  it("returns a parse error verbatim, with a remedy, and does not retry it", async () => {
    const fetchMock = routes({
      "/api/v1/query": jsonResponse(
        {
          status: "error",
          errorType: "bad_data",
          error: 'invalid parameter "query": 1:5: parse error: unclosed left parenthesis',
        },
        { status: 400 },
      ),
    });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("prometheus_query", { query: "sum(" });
    expect(res.isToolError).toBe(true);
    expect(res.error).toMatch(/^bad_data: .*unclosed left parenthesis/);
    expect(res.remedy).toMatch(/does not parse/);
    expect(h.callCount()).toBe(1);
  });

  it("does not retry a query timeout, which would triple the load that caused it", async () => {
    const fetchMock = routes({
      "/api/v1/query": jsonResponse(
        {
          status: "error",
          errorType: "timeout",
          error: "query timed out in expression evaluation",
        },
        { status: 503 },
      ),
    });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("prometheus_query", { query: "up" });
    expect(res.remedy).toMatch(/Narrow the selector/);
    expect(h.callCount()).toBe(1);
  });

  it("retries a proxy's 502, and keeps the status when the body is HTML", async () => {
    let n = 0;
    const fetchMock = routes({
      "/api/v1/query": () =>
        ++n === 1 ? new Response("<html>Bad Gateway</html>", { status: 502 }) : success(upVector),
    });
    const h = await connect({ ...BASE_ENV, PROMETHEUS_MAX_RETRIES: "1" }, fetchMock);
    const res = await h.call("prometheus_query", { query: "up" });
    expect(res.isToolError).toBe(false);
    expect(h.callCount()).toBe(2);
  });

  it("switches to a form POST when the query would make the URL too long", async () => {
    const h = await connect(BASE_ENV, routes({ "/api/v1/query": upVector }));
    const query = `up{instance=~"${Array.from({ length: 400 }, (_, i) => `host-${i}`).join("|")}"}`;
    await h.call("prometheus_query", { query });
    expect(h.methods()[0]).toBe("POST");
    expect(new URLSearchParams(h.bodyAt(0)).get("query")).toBe(query);
  });

  it("explains a time it cannot read without calling Prometheus", async () => {
    const h = await connect(BASE_ENV, routes({}));
    const res = await h.call("prometheus_query", { query: "up", time: "yesterday" });
    expect(res.error).toMatch(/Cannot read "yesterday"/);
    expect(h.callCount()).toBe(0);
  });
});

describe("prometheus_query_range", () => {
  it("lays values on the step grid, with null for a missing sample", async () => {
    const start = NOW - 120;
    const h = await connect(BASE_ENV, routes({ "/api/v1/query_range": matrix(60, start) }));
    const res = await h.call("prometheus_query_range", { query: "x", start: "now-2m", step: "1m" });
    expect(res).toMatchObject({
      start: "2026-01-31T11:58:00Z",
      step: "1m",
      points: 3,
      total: 2,
      common_labels: { cluster: "eu" },
      series: [
        {
          labels: { namespace: "a" },
          stats: { min: 1, max: 3, avg: 2, last: 3 },
          values: [1, null, 3],
        },
        { labels: { namespace: "b" }, stats: { min: 5, max: 20, last: 5 }, values: [10, 20, 5] },
      ],
    });
  });

  it("picks a round step for about 60 points and aligns the start to it", async () => {
    const h = await connect(
      BASE_ENV,
      routes({ "/api/v1/query_range": { resultType: "matrix", result: [] } }),
    );
    await h.call("prometheus_query_range", { query: "x", start: "now-6h" });
    const url = h.urls()[0] as URL;
    expect(url.searchParams.get("step")).toBe("600");
    expect(Number(url.searchParams.get("start")) % 600).toBe(0);
    expect(url.searchParams.get("end")).toBe(String(NOW));
  });

  it("ranks by max before cutting, and drops values in the stats view", async () => {
    const start = NOW - 120;
    const h = await connect(BASE_ENV, routes({ "/api/v1/query_range": matrix(60, start) }));
    const res = await h.call("prometheus_query_range", {
      query: "x",
      start: "now-2m",
      step: "1m",
      sort: "max",
      view: "stats",
      limit: 1,
    });
    expect(res.truncated).toBe(true);
    expect(res.series).toEqual([
      {
        labels: { cluster: "eu", namespace: "b" },
        stats: { min: 5, max: 20, avg: 11.67, last: 5 },
      },
    ]);
  });

  it("refuses a step that would return too many points, naming one that would not", async () => {
    const h = await connect(BASE_ENV, routes({}));
    const res = await h.call("prometheus_query_range", {
      query: "x",
      start: "now-7d",
      step: "15s",
    });
    expect(res.error).toMatch(/too many/);
    expect(res.error).toMatch(/raise step to at least \d+s/);
    expect(h.callCount()).toBe(0);
  });
});

describe("discovery", () => {
  it("finds metrics by their help text, not only their name", async () => {
    const fetchMock = routes({
      "/api/v1/label/__name__/values": ["node_filesystem_avail_bytes", "up", "http_requests_total"],
      "/api/v1/metadata": {
        node_filesystem_avail_bytes: [
          { type: "gauge", help: "Filesystem space available on disk.", unit: "" },
        ],
        http_requests: [{ type: "counter", help: "Requests.", unit: "" }],
      },
    });
    const h = await connect(BASE_ENV, fetchMock);
    const disk = await h.call("prometheus_list_metrics", { search: "disk" });
    expect(disk.metrics).toEqual([
      {
        name: "node_filesystem_avail_bytes",
        type: "gauge",
        help: "Filesystem space available on disk.",
      },
    ]);
    // OpenMetrics keys a counter's metadata without its _total suffix.
    const all = await h.call("prometheus_list_metrics", { search: "http" });
    expect(all.metrics[0]).toMatchObject({ name: "http_requests_total", type: "counter" });
  });

  it("defaults the label window to the last hour, not the whole retention", async () => {
    const h = await connect(BASE_ENV, routes({ "/api/v1/label/namespace/values": ["a", "b"] }));
    await h.call("prometheus_list_label_values", { label: "namespace" });
    expect((h.urls()[0] as URL).searchParams.get("start")).toBe(String(NOW - 3600));
  });

  it("takes the default hour back from end, so a past end alone is not an empty window", async () => {
    const h = await connect(BASE_ENV, routes({ "/api/v1/labels": ["job"] }));
    await h.call("prometheus_list_labels", { end: "now-2d" });
    const params = (h.urls()[0] as URL).searchParams;
    expect(params.get("end")).toBe(String(NOW - 2 * 86_400));
    expect(params.get("start")).toBe(String(NOW - 2 * 86_400 - 3600));
  });

  it("describes a histogram by its base name", async () => {
    const fetchMock = routes({
      "/api/v1/metadata": { req_seconds: [{ type: "histogram", help: "Latency.", unit: "" }] },
      "/api/v1/query": {
        resultType: "vector",
        result: [
          { metric: { __name__: "req_seconds_bucket" }, value: [NOW, "4"] },
          { metric: { __name__: "req_seconds_count" }, value: [NOW, "2"] },
        ],
      },
      "/api/v1/series": [
        { __name__: "req_seconds_bucket", path: "/a", le: "0.1" },
        { __name__: "req_seconds_bucket", path: "/a", le: "+Inf" },
        { __name__: "req_seconds_count", path: "/a" },
        { __name__: "req_seconds_count", path: "/b" },
      ],
    });
    const res = await (
      await connect(BASE_ENV, fetchMock)
    ).call("prometheus_describe_metric", {
      metric: "req_seconds",
    });
    expect(res).toMatchObject({
      type: "histogram",
      series: { req_seconds_bucket: 4, req_seconds_count: 2 },
      labels: {
        le: { values: 2, onSeries: 2 },
        path: { values: 2, examples: ["/a", "/b"] },
      },
    });
  });
});

describe("alerts, rules and targets", () => {
  it("lists firing before pending and critical before warning", async () => {
    const fetchMock = routes({
      "/api/v1/alerts": {
        alerts: [
          { labels: { alertname: "Slow", severity: "warning" }, state: "firing", value: "1" },
          { labels: { alertname: "Soon", severity: "critical" }, state: "pending", value: "1" },
          {
            labels: { alertname: "Down", severity: "critical", job: "api" },
            state: "firing",
            value: "1e+02",
            annotations: { summary: "s" },
          },
        ],
      },
    });
    const res = await (await connect(BASE_ENV, fetchMock)).call("prometheus_list_alerts");
    expect(res.alerts.map((a: { alertname: string }) => a.alertname)).toEqual([
      "Down",
      "Slow",
      "Soon",
    ]);
    expect(res.alerts[0]).toEqual({
      alertname: "Down",
      state: "firing",
      severity: "critical",
      value: 100,
      labels: { job: "api" },
      summary: "s",
    });
    expect(res.byState).toEqual({ firing: 2, pending: 1 });
  });

  it("finds rules that fail to evaluate", async () => {
    const fetchMock = routes({
      "/api/v1/rules": {
        groups: [
          {
            name: "g",
            file: "/etc/rules.yaml",
            rules: [
              { type: "recording", name: "ok:rule", query: "sum(x)", health: "ok" },
              {
                type: "alerting",
                name: "Broken",
                query: "x",
                health: "err",
                lastError: "many-to-many",
                state: "inactive",
                duration: 300,
              },
            ],
          },
        ],
      },
    });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("prometheus_list_rules", { health: "err" });
    expect(res.rules).toEqual([
      {
        group: "g",
        name: "Broken",
        type: "alert",
        state: "inactive",
        health: "err",
        lastError: "many-to-many",
        query: "x",
        for: "5m",
      },
    ]);
    expect((h.urls()[0] as URL).searchParams.get("exclude_alerts")).toBe("true");
  });

  it("lists unhealthy targets by default, never their discovered labels", async () => {
    const fetchMock = routes({
      "/api/v1/targets": {
        activeTargets: [target("a", "up"), target("b", "down"), target("c", "up", "p2")],
      },
    });
    const h = await connect(BASE_ENV, fetchMock);
    const res = await h.call("prometheus_list_targets");
    expect(res.totals).toEqual({ up: 2, down: 1, unknown: 0, pools: 2 });
    expect(res.unhealthyPools).toEqual([{ pool: "p1", up: 1, down: 1 }]);
    expect(res.targets).toEqual([
      {
        pool: "p1",
        health: "down",
        instance: "b",
        job: "j",
        url: "http://b/metrics",
        lastError: "server returned HTTP status 404 Not Found",
        lastScrape: "2026-01-31T11:59:58Z",
        scrapeMs: 12,
      },
    ]);
    expect((h.urls()[0] as URL).searchParams.get("state")).toBe("active");
  });
});

describe("prometheus_get_tsdb_status", () => {
  it("turns the top-N lists into objects and the head range, in milliseconds, into times", async () => {
    const h = await connect(
      BASE_ENV,
      routes({
        "/api/v1/status/tsdb": {
          headStats: {
            numSeries: 812_345,
            numLabelPairs: 4210,
            chunkCount: 901_000,
            // Milliseconds, unlike every other time in the API.
            minTime: (NOW - 7200) * 1000,
            maxTime: NOW * 1000,
          },
          seriesCountByMetricName: [
            { name: "apiserver_request_duration_seconds_bucket", value: 40_000 },
            { name: "etcd_request_duration_seconds_bucket", value: 21_000 },
          ],
          labelValueCountByLabelName: [{ name: "pod", value: 1200 }],
          memoryInBytesByLabelName: [{ name: "__name__", value: 5_000_000 }],
          seriesCountByLabelValuePair: [{ name: "namespace=monitoring", value: 30_000 }],
        },
      }),
    );
    const res = await h.call("prometheus_get_tsdb_status", { limit: 5 });
    expect((h.urls()[0] as URL).searchParams.get("limit")).toBe("5");
    expect(res).toEqual({
      isToolError: false,
      head: {
        series: 812_345,
        labelPairs: 4210,
        chunks: 901_000,
        from: "2026-01-31T10:00:00Z",
        to: "2026-01-31T12:00:00Z",
      },
      seriesByMetric: {
        apiserver_request_duration_seconds_bucket: 40_000,
        etcd_request_duration_seconds_bucket: 21_000,
      },
      valuesByLabel: { pod: 1200 },
      seriesByLabelPair: { "namespace=monitoring": 30_000 },
      memoryBytesByLabel: { __name__: 5_000_000 },
    });
  });
});

describe("prometheus_request", () => {
  it("only reaches /api/v1", async () => {
    const h = await connect(BASE_ENV, routes({}));
    // The URL parser resolves a percent-encoded dot segment exactly like `..`.
    for (const path of [
      "/-/quit",
      "/api/v1/../-/quit",
      "/api/v1/query?x=1",
      "/api/v1/%2e%2e/%2e%2e/federate",
      "/api/v1/.%2E/.%2e/-/healthy",
    ]) {
      const res = await h.call("prometheus_request", { path });
      expect(res.isToolError, path).toBe(true);
    }
    expect(h.callCount()).toBe(0);
  });

  it("cuts a large answer and says so", async () => {
    const h = await connect(
      BASE_ENV,
      routes({ "/api/v1/targets/metadata": Array.from({ length: 500 }, (_, i) => ({ i })) }),
    );
    const res = await h.call("prometheus_request", {
      path: "/api/v1/targets/metadata",
      max_chars: 100,
    });
    expect(res.truncated).toBe(true);
    expect((res.data as string).length).toBe(100);
  });
});

describe("admin tools", () => {
  const WRITES = { ...BASE_ENV, PROMETHEUS_ALLOW_WRITES: "1" };

  it("refuses to delete without confirm, at the protocol layer", async () => {
    const h = await connect(WRITES, routes({}));
    const res = await h.call("prometheus_delete_series", { match: ['{job="old"}'] });
    expect(res.isToolError).toBe(true);
    expect(h.callCount()).toBe(0);
  });

  it("refuses when the selectors match more than max_series, and deletes nothing", async () => {
    const h = await connect(
      WRITES,
      routes({
        "/api/v1/series": Array.from({ length: 11 }, (_, i) => ({ __name__: "x", i: String(i) })),
      }),
    );
    const res = await h.call("prometheus_delete_series", {
      match: ["x"],
      max_series: 10,
      confirm: true,
    });
    expect(res.error).toMatch(/more than 10 series; nothing was deleted/);
    expect(h.urls().map((u) => u.pathname)).toEqual(["/api/v1/series"]);
  });

  it("deletes after counting, and reports how many", async () => {
    const h = await connect(
      WRITES,
      routes({
        "/api/v1/series": [{ __name__: "x" }, { __name__: "x", a: "1" }],
        "/api/v1/admin/tsdb/delete_series": new Response(null, { status: 204 }),
      }),
    );
    const res = await h.call("prometheus_delete_series", {
      match: ["x"],
      end: "now-1d",
      confirm: true,
    });
    expect(res.deleted).toBe(2);
    expect(h.methods()[1]).toBe("POST");
    const form = new URLSearchParams(h.bodyAt(1));
    expect(form.getAll("match[]")).toEqual(["x"]);
    expect(form.get("end")).toBe(String(NOW - 86_400));
  });

  it("reloads with a POST to /-/reload, which answers 200 with no body", async () => {
    const h = await connect(WRITES, routes({ "/-/reload": new Response(null, { status: 200 }) }));
    const res = await h.call("prometheus_reload_config");
    expect(res).toEqual({ isToolError: false, reloaded: true });
    expect(h.methods()).toEqual(["POST"]);
  });

  it("passes on why a reload failed, which Prometheus sends as plain text", async () => {
    const reason =
      "failed to reload config: couldn't load configuration (--config.file=/etc/prometheus/prometheus.yml): yaml: line 3";
    const h = await connect(WRITES, routes({ "/-/reload": new Response(reason, { status: 500 }) }));
    const res = await h.call("prometheus_reload_config");
    expect(res.isToolError).toBe(true);
    expect(res.status).toBe(500);
    expect(res.details).toBe(reason);
    // A bad config answers the same again: not retried.
    expect(h.callCount()).toBe(1);
  });

  // Prometheus's own answers (web/api/v1/api.go, web/web.go): the admin API
  // off is an `unavailable` error on HTTP 500, the lifecycle API off a 403.
  it("explains an admin API that is switched off", async () => {
    const h = await connect(
      WRITES,
      routes({
        "/api/v1/admin/tsdb/clean_tombstones": jsonResponse(
          { status: "error", errorType: "unavailable", error: "admin APIs disabled" },
          { status: 500 },
        ),
      }),
    );
    const res = await h.call("prometheus_clean_tombstones", { confirm: true });
    expect(res.isToolError).toBe(true);
    expect(res.remedy).toMatch(/--web.enable-admin-api/);
    expect(h.callCount()).toBe(1);
  });

  it("explains a lifecycle API that is switched off", async () => {
    const h = await connect(
      WRITES,
      routes({ "/-/reload": new Response("Lifecycle API is not enabled.", { status: 403 }) }),
    );
    const res = await h.call("prometheus_reload_config");
    expect(res.isToolError).toBe(true);
    expect(res.remedy).toMatch(/--web.enable-lifecycle/);
  });

  it("explains a 404 from a backend without the admin endpoints", async () => {
    const h = await connect(WRITES, routes({}));
    const res = await h.call("prometheus_clean_tombstones", { confirm: true });
    expect(res.remedy).toMatch(/do not implement the admin API/);
  });
});
