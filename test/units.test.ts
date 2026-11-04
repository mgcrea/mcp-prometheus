import { describe, expect, it } from "vitest";

import { parseExternalLabels } from "#/client/identity";
import { backoffMs, retryAfterMs } from "#/client/prometheus";
import { baseMetricName, round, splitCommonLabels, toValue } from "#/client/shape";
import { autoStep, formatDuration, parseDuration, parseTime } from "#/client/time";
import { isConfigured, loadConfig, setupInstructions } from "#/config";
import { NOW } from "#test/helpers";

describe("durations", () => {
  it("reads Prometheus durations and bare seconds", () => {
    expect(parseDuration("1h30m")).toBe(5400);
    expect(parseDuration("5m")).toBe(300);
    expect(parseDuration("250ms")).toBe(0.25);
    expect(parseDuration("90")).toBe(90);
    expect(parseDuration("1.5h")).toBeUndefined();
    expect(parseDuration("five minutes")).toBeUndefined();
  });

  it("formats them back", () => {
    expect(formatDuration(5400)).toBe("1h30m");
    expect(formatDuration(120)).toBe("2m");
    expect(formatDuration(86_400)).toBe("1d");
  });
});

describe("times", () => {
  it("resolves the relative forms against one now", () => {
    expect(parseTime("now", NOW)).toBe(NOW);
    expect(parseTime("now-1h", NOW)).toBe(NOW - 3600);
    expect(parseTime("-30m", NOW)).toBe(NOW - 1800);
    expect(parseTime("now+5m", NOW)).toBe(NOW + 300);
  });

  it("reads RFC3339 and unix seconds", () => {
    expect(parseTime("2026-01-31T12:00:00Z", 0)).toBe(NOW);
    expect(parseTime(String(NOW), 0)).toBe(NOW);
  });

  // The commonest wrong unit. Passed through, Prometheus reads it as a date in
  // the year 58000 and answers with nothing at all.
  it("takes a millisecond timestamp for what it is", () => {
    expect(parseTime(String(NOW * 1000), 0)).toBe(NOW);
  });

  it("explains a time it cannot read", () => {
    expect(() => parseTime("yesterday", NOW)).toThrow(/now-1h/);
  });

  it("picks round steps", () => {
    expect(autoStep(3600, 60)).toBe(60);
    expect(autoStep(7200, 60)).toBe(120);
    expect(autoStep(6 * 3600, 60)).toBe(600);
    expect(autoStep(7 * 86_400, 60)).toBe(10_800);
  });
});

/** A 429 carrying the given Retry-After header, or none. */
const withRetryAfter = (value?: string) =>
  new Response(null, {
    status: 429,
    headers: value === undefined ? {} : { "Retry-After": value },
  });

describe("retry timing", () => {
  it("doubles the backoff from 500ms and caps it at 4s", () => {
    expect([0, 1, 2, 3, 4, 10].map(backoffMs)).toEqual([500, 1000, 2000, 4000, 4000, 4000]);
  });

  it("honours Retry-After in seconds, clamped to 0-30s", () => {
    expect(["2", "0.5", "0", "-3", "120"].map((v) => retryAfterMs(withRetryAfter(v)))).toEqual([
      2000, 500, 0, 0, 30_000,
    ]);
  });

  it("leaves an HTTP-date or missing Retry-After to the backoff", () => {
    expect(retryAfterMs(withRetryAfter("Wed, 21 Oct 2026 07:28:00 GMT"))).toBeUndefined();
    expect(retryAfterMs(withRetryAfter())).toBeUndefined();
  });
});

describe("value shaping", () => {
  it("rounds fractions but never whole numbers", () => {
    expect(round(0.005732144858390525, 4)).toBe(0.005732);
    expect(round(807227, 4)).toBe(807227);
    expect(round(12345.678, 4)).toBe(12346);
    expect(round(1.23456, 0)).toBe(1.23456);
  });

  it("keeps the values JSON cannot spell as strings", () => {
    expect(toValue("NaN", 4)).toBe("NaN");
    expect(toValue("+Inf", 4)).toBe("+Inf");
    expect(toValue("1e+02", 4)).toBe(100);
  });

  it("hoists labels every series shares", () => {
    const { common, rest } = splitCommonLabels([
      { __name__: "up", job: "a", instance: "1" },
      { __name__: "up", job: "a", instance: "2" },
    ]);
    expect(common).toEqual({ __name__: "up", job: "a" });
    expect(rest).toEqual([{ instance: "1" }, { instance: "2" }]);
  });

  it("leaves a single series alone", () => {
    const { common, rest } = splitCommonLabels([{ job: "a" }]);
    expect(common).toEqual({});
    expect(rest).toEqual([{ job: "a" }]);
  });

  it("maps series names to the name metadata is keyed by", () => {
    expect(baseMetricName("http_request_duration_seconds_bucket")).toBe(
      "http_request_duration_seconds",
    );
    expect(baseMetricName("up")).toBe("up");
  });
});

describe("external labels", () => {
  it("reads them out of Prometheus's config YAML", () => {
    const yaml = [
      "global:",
      "  scrape_interval: 30s",
      "  external_labels:",
      "    cluster: prod-eu",
      '    prometheus: "monitoring/k8s"',
      "  metric_name_validation_scheme: utf8",
      "scrape_configs: []",
    ].join("\n");
    expect(parseExternalLabels(yaml)).toEqual({ cluster: "prod-eu", prometheus: "monitoring/k8s" });
  });

  it("is empty when there are none", () => {
    expect(parseExternalLabels("global:\n  scrape_interval: 30s\n")).toEqual({});
  });
});

describe("config", () => {
  it("needs only a URL: Prometheus itself has no auth", () => {
    expect(isConfigured(loadConfig({ PROMETHEUS_URL: "http://localhost:9090" }))).toBe(true);
  });

  it("refuses credentials embedded in the URL rather than echo them in every log line", () => {
    const config = loadConfig({ PROMETHEUS_URL: "https://user:pw@prom.test" });
    expect(isConfigured(config)).toBe(false);
    expect(config.url).toBeUndefined();
    expect(setupInstructions(config).join(" ")).toMatch(/PROMETHEUS_USERNAME/);
  });

  it("reports a token alongside basic auth instead of guessing which wins", () => {
    const config = loadConfig({
      PROMETHEUS_URL: "https://prom.test",
      PROMETHEUS_TOKEN: "t",
      PROMETHEUS_USERNAME: "u",
      PROMETHEUS_PASSWORD: "p",
    });
    expect(isConfigured(config)).toBe(false);
    expect(setupInstructions(config).join(" ")).toMatch(/keep only one/);
  });

  it("reports half of a basic-auth pair", () => {
    const config = loadConfig({ PROMETHEUS_URL: "https://prom.test", PROMETHEUS_USERNAME: "u" });
    expect(setupInstructions(config).join(" ")).toMatch(
      /both PROMETHEUS_USERNAME and PROMETHEUS_PASSWORD/,
    );
  });

  it("reports malformed PROMETHEUS_HEADERS rather than throwing", () => {
    const config = loadConfig({
      PROMETHEUS_URL: "https://prom.test",
      PROMETHEUS_HEADERS: "X-Org: 1",
    });
    expect(isConfigured(config)).toBe(false);
    expect(setupInstructions(config).join(" ")).toMatch(/JSON object/);
  });

  it("ignores an out-of-range timeout instead of failing to start", () => {
    expect(loadConfig({ PROMETHEUS_TIMEOUT: "-5" }).timeoutSeconds).toBe(30);
  });

  it("warns about an unreadable tuning value, applies its default, and stays configured", () => {
    const config = loadConfig({
      PROMETHEUS_URL: "https://prom.test",
      PROMETHEUS_TIMEOUT: "soon",
      PROMETHEUS_MAX_RETRIES: "lots",
      PROMETHEUS_ALLOW_WRITES: "enable",
      PROMETHEUS_UI_LINKS: "nope",
    });
    expect(isConfigured(config)).toBe(true);
    expect(config).toMatchObject({
      timeoutSeconds: 30,
      maxRetries: 2,
      allowWrites: false,
      uiLinks: true,
    });
    expect(config.warnings.map((w) => w.split("=")[0])).toEqual([
      "PROMETHEUS_ALLOW_WRITES",
      "PROMETHEUS_TIMEOUT",
      "PROMETHEUS_MAX_RETRIES",
      "PROMETHEUS_UI_LINKS",
    ]);
  });

  it("reads every documented boolean spelling without a warning", () => {
    for (const [v, expected] of [
      ["1", true],
      ["Yes", true],
      ["on", true],
      ["0", false],
      ["false", false],
      ["OFF", false],
    ] as const) {
      const config = loadConfig({ PROMETHEUS_UI_LINKS: v });
      expect(config.uiLinks, v).toBe(expected);
      expect(config.warnings, v).toEqual([]);
    }
  });

  it("reads PROMETHEUS_TIMEOUT as seconds or as a Prometheus duration", () => {
    expect(
      ["60", "60s", "2m", "1m30s", "1.5"].map(
        (v) => loadConfig({ PROMETHEUS_TIMEOUT: v }).timeoutSeconds,
      ),
    ).toEqual([60, 60, 120, 90, 1.5]);
  });

  it("keeps a tuning value at the schema's bounds, and defaults one past them", () => {
    expect(
      ["0", "0.5", "600", "601"].map((v) => loadConfig({ PROMETHEUS_TIMEOUT: v }).timeoutSeconds),
    ).toEqual([30, 0.5, 600, 30]);
    expect(
      ["-1", "0", "1.5", "10", "11"].map(
        (v) => loadConfig({ PROMETHEUS_MAX_RETRIES: v }).maxRetries,
      ),
    ).toEqual([2, 0, 2, 10, 2]);
  });
});
