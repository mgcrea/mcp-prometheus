// The context-window layer. Measured on a kube-prometheus-stack install with
// ~800k head series, 268 targets and 40 rule groups, the raw answers are:
//
//   /api/v1/targets?state=active      1.5 MB  (each target carries ~60 __meta_* discoveredLabels)
//   /api/v1/targets?state=dropped     15 MB
//   /api/v1/metadata                  420 KB
//   /api/v1/label/__name__/values     144 KB  (3,300 names)
//   /api/v1/rules                     200 KB
//
// and a plain `up` query repeats the same nine labels on each of 124 series,
// with every value a string holding up to 18 significant digits. So:
//
// - Labels shared by every returned series are hoisted once into
//   `common_labels`, and each series keeps only what tells it apart.
// - Values are numbers rounded to `precision` significant digits. NaN and
//   ±Inf stay strings, because JSON has no spelling for them.
// - A range result is laid on its step grid: one `values` array per series,
//   with null where a sample is missing, instead of a [timestamp, "value"]
//   pair per point. The grid is given once by start/step.
// - Lists are cut at `limit` and say so (`total`, `truncated`), never silently.

import { formatDuration, isoTime } from "#/client/time";

type Rec = Record<string, unknown>;
export type Labels = Record<string, string>;

export const isRecord = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A sample value as a JSON number, except the three JSON cannot hold. */
export type Value = number | "NaN" | "+Inf" | "-Inf";

/**
 * Round to `digits` significant digits, but never into the integer part:
 * a byte count of 807227 stays 807227, 0.005732144858 becomes 0.005732.
 * `digits` of 0 means exact.
 */
export const round = (n: number, digits: number): number => {
  if (digits <= 0 || !Number.isFinite(n) || Number.isInteger(n) || n === 0) return n;
  const intDigits = Math.floor(Math.log10(Math.abs(n))) + 1;
  if (intDigits >= digits) return Math.round(n);
  return Number(n.toPrecision(digits));
};

export const toValue = (raw: string, digits: number): Value => {
  if (raw === "NaN" || raw === "+Inf" || raw === "-Inf") return raw;
  return round(Number(raw), digits);
};

type HistogramPoint = { count: string; sum: string };
type Sample = [number, string];
type HistogramSample = [number, HistogramPoint];

/** A native histogram has no single value; its count and sum are what a reader can use. */
const histogramValue = (h: HistogramPoint, digits: number) => ({
  count: toValue(h.count, digits),
  sum: toValue(h.sum, digits),
});

/**
 * Split off the labels every series shares. With one series there is nothing
 * to compare against, so its labels stay where they are.
 */
export const splitCommonLabels = (metrics: Labels[]): { common: Labels; rest: Labels[] } => {
  const [first, ...others] = metrics;
  if (!first || others.length === 0) return { common: {}, rest: metrics };
  const common = Object.fromEntries(
    Object.entries(first).filter(([k, v]) => others.every((m) => m[k] === v)),
  );
  const rest = metrics.map((m) =>
    Object.fromEntries(Object.entries(m).filter(([k]) => !(k in common))),
  );
  return { common, rest };
};

const withLabels = (labels: Labels): { labels?: Labels } =>
  Object.keys(labels).length > 0 ? { labels } : {};

const numeric = (values: (Value | null)[]): number[] =>
  values.filter((v): v is number => typeof v === "number");

export type SeriesStats = { min: number; max: number; avg: number; last: Value | null };

export const stats = (values: (Value | null)[], digits: number): SeriesStats | undefined => {
  const nums = numeric(values);
  if (nums.length === 0) return undefined;
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const n of nums) {
    if (n < min) min = n;
    if (n > max) max = n;
    sum += n;
  }
  let last: Value | null = null;
  for (let i = values.length - 1; i >= 0; i--) {
    if (values[i] !== null && values[i] !== undefined) {
      last = values[i] as Value;
      break;
    }
  }
  return {
    min: round(min, digits),
    max: round(max, digits),
    avg: round(sum / nums.length, digits),
    last,
  };
};

type VectorItem = { metric: Labels; value?: Sample; histogram?: HistogramSample };
type MatrixItem = { metric: Labels; values?: Sample[]; histograms?: HistogramSample[] };

export type QueryData =
  | { resultType: "vector"; result: VectorItem[] }
  | { resultType: "matrix"; result: MatrixItem[] }
  | { resultType: "scalar"; result: Sample }
  | { resultType: "string"; result: Sample };

/** An instant query. Upstream order is kept, so sort(), sort_desc() and topk() mean what they say. */
export const shapeInstant = (data: QueryData, opts: { limit: number; precision: number }): Rec => {
  const { limit, precision } = opts;
  if (data.resultType === "scalar" || data.resultType === "string") {
    const [t, v] = data.result;
    return {
      resultType: data.resultType,
      time: isoTime(t),
      value: data.resultType === "scalar" ? toValue(v, precision) : v,
    };
  }

  const total = data.result.length;
  if (data.resultType === "matrix") {
    // A range-vector selector (`up[5m]`) evaluated at one instant: raw samples
    // at their scrape timestamps, so there is no grid to lay them on.
    const kept = data.result.slice(0, limit);
    const { common, rest } = splitCommonLabels(kept.map((s) => s.metric));
    return {
      resultType: "matrix",
      total,
      ...(total > kept.length ? { truncated: true } : {}),
      ...(Object.keys(common).length ? { common_labels: common } : {}),
      series: kept.map((s, i) => ({
        ...withLabels(rest[i] as Labels),
        samples: s.values
          ? s.values.map(([t, v]) => [t, toValue(v, precision)])
          : (s.histograms ?? []).map(([t, h]) => [t, histogramValue(h, precision)]),
      })),
    };
  }

  const kept = data.result.slice(0, limit);
  const { common, rest } = splitCommonLabels(kept.map((s) => s.metric));
  const first = kept[0];
  const time = first?.value?.[0] ?? first?.histogram?.[0];
  return {
    resultType: "vector",
    ...(time !== undefined ? { time: isoTime(time) } : {}),
    total,
    ...(total > kept.length ? { truncated: true } : {}),
    ...(Object.keys(common).length ? { common_labels: common } : {}),
    series: kept.map((s, i) => ({
      ...withLabels(rest[i] as Labels),
      value: s.value
        ? toValue(s.value[1], precision)
        : s.histogram
          ? histogramValue(s.histogram[1], precision)
          : null,
    })),
  };
};

export type RangeSort = "labels" | "max" | "avg" | "last";

const sortKey = (s: SeriesStats | undefined, by: RangeSort): number => {
  if (!s) return -Infinity;
  if (by === "last") return typeof s.last === "number" ? s.last : -Infinity;
  return by === "max" ? s.max : s.avg;
};

/** A range query, laid on its step grid. */
export const shapeRange = (
  data: { resultType: "matrix"; result: MatrixItem[] },
  opts: {
    start: number;
    end: number;
    step: number;
    limit: number;
    precision: number;
    sort: RangeSort;
    view: "values" | "stats";
  },
): Rec => {
  const { start, end, step, limit, precision, sort, view } = opts;
  const points = Math.floor((end - start) / step) + 1;
  const all = data.result.map((s) => {
    const values: (Value | null)[] = Array.from({ length: points }, () => null);
    for (const [t, v] of s.values ?? []) {
      const i = Math.round((t - start) / step);
      if (i >= 0 && i < points) values[i] = toValue(v, precision);
    }
    // A native histogram series is graphed by its count; sum is rarely what is meant.
    for (const [t, h] of s.histograms ?? []) {
      const i = Math.round((t - start) / step);
      if (i >= 0 && i < points) values[i] = toValue(h.count, precision);
    }
    return { metric: s.metric, values, stats: stats(values, precision) };
  });
  if (sort !== "labels") all.sort((a, b) => sortKey(b.stats, sort) - sortKey(a.stats, sort));

  const kept = all.slice(0, limit);
  const { common, rest } = splitCommonLabels(kept.map((s) => s.metric));
  return {
    resultType: "matrix",
    start: isoTime(start),
    end: isoTime(start + (points - 1) * step),
    step: formatDuration(step),
    points,
    total: all.length,
    ...(all.length > kept.length ? { truncated: true } : {}),
    ...(Object.keys(common).length ? { common_labels: common } : {}),
    series: kept.map((s, i) => {
      const gaps = s.values.filter((v) => v === null).length;
      return {
        ...withLabels(rest[i] as Labels),
        ...(s.stats ? { stats: s.stats } : {}),
        ...(gaps > 0 && view === "stats" ? { missing_points: gaps } : {}),
        ...(view === "values" ? { values: s.values } : {}),
      };
    }),
  };
};

// ── Alerts ──────────────────────────────────────────────────────────────────

type RawAlert = {
  labels: Labels;
  annotations?: Labels;
  state: string;
  activeAt?: string;
  value?: string;
  keepFiringSince?: string;
};

const SEVERITY_RANK: Record<string, number> = {
  critical: 0,
  error: 1,
  high: 1,
  warning: 2,
  medium: 2,
  info: 3,
  low: 3,
  none: 4,
};
const STATE_RANK: Record<string, number> = { firing: 0, pending: 1 };

const severityRank = (s: string | undefined): number => SEVERITY_RANK[s ?? ""] ?? 3.5;

export const shapeAlert = (a: RawAlert): Rec => {
  const { alertname, severity, ...labels } = a.labels;
  const { summary, description, ...annotations } = a.annotations ?? {};
  const value = a.value !== undefined ? Number(a.value) : undefined;
  return {
    alertname,
    state: a.state,
    ...(severity ? { severity } : {}),
    ...(a.activeAt ? { activeAt: a.activeAt.replace(/\.\d+Z$/, "Z") } : {}),
    ...(value !== undefined && Number.isFinite(value) ? { value: round(value, 4) } : {}),
    ...withLabels(labels),
    ...(summary ? { summary } : {}),
    ...(description ? { description } : {}),
    ...(Object.keys(annotations).length ? { annotations } : {}),
  };
};

export const sortAlerts = <T extends RawAlert>(alerts: T[]): T[] =>
  alerts.toSorted(
    (a, b) =>
      (STATE_RANK[a.state] ?? 2) - (STATE_RANK[b.state] ?? 2) ||
      severityRank(a.labels.severity) - severityRank(b.labels.severity) ||
      (a.labels.alertname ?? "").localeCompare(b.labels.alertname ?? ""),
  );

export const countBy = <T>(
  items: T[],
  key: (item: T) => string | undefined,
): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const item of items) {
    const k = key(item) ?? "none";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

// ── Rules ───────────────────────────────────────────────────────────────────

export type RawRule = {
  type: "alerting" | "recording";
  name: string;
  query: string;
  health: string;
  lastError?: string;
  state?: string;
  duration?: number;
  keepFiringFor?: number;
  labels?: Labels;
  annotations?: Labels;
  lastEvaluation?: string;
};

export type RawGroup = { name: string; file: string; interval?: number; rules: RawRule[] };

export const shapeRule = (group: string, r: RawRule, includeQuery: boolean): Rec => ({
  group,
  name: r.name,
  type: r.type === "alerting" ? "alert" : "record",
  ...(r.state ? { state: r.state } : {}),
  health: r.health,
  ...(r.lastError ? { lastError: r.lastError } : {}),
  ...(includeQuery ? { query: r.query } : {}),
  ...(r.duration ? { for: formatDuration(r.duration) } : {}),
  ...(r.keepFiringFor ? { keepFiringFor: formatDuration(r.keepFiringFor) } : {}),
  ...(r.labels && Object.keys(r.labels).length ? { labels: r.labels } : {}),
  ...(r.annotations?.summary ? { summary: r.annotations.summary } : {}),
});

// ── Targets ─────────────────────────────────────────────────────────────────

export type RawTarget = {
  scrapePool: string;
  scrapeUrl: string;
  labels: Labels;
  health: string;
  lastError?: string;
  lastScrape?: string;
  lastScrapeDuration?: number;
  scrapeInterval?: string;
};

/** `discoveredLabels` (the ~60 __meta_* labels before relabeling) is always dropped. */
export const shapeTarget = (t: RawTarget): Rec => {
  const { instance, job, ...labels } = t.labels;
  return {
    pool: t.scrapePool,
    health: t.health,
    ...(instance ? { instance } : {}),
    ...(job ? { job } : {}),
    ...withLabels(labels),
    url: t.scrapeUrl,
    ...(t.lastError ? { lastError: t.lastError } : {}),
    ...(t.lastScrape && !t.lastScrape.startsWith("0001-")
      ? { lastScrape: t.lastScrape.replace(/\.\d+(Z|[+-]\d\d:\d\d)$/, "$1") }
      : {}),
    ...(t.lastScrapeDuration !== undefined
      ? { scrapeMs: Math.round(t.lastScrapeDuration * 1000) }
      : {}),
  };
};

// ── TSDB ────────────────────────────────────────────────────────────────────

type NameValue = { name: string; value: number };

/** The top-N lists come as [{name, value}]; an object keyed by name says the same in half. */
export const pairs = (list: NameValue[] | undefined): Record<string, number> =>
  Object.fromEntries((list ?? []).map((x) => [x.name, x.value]));

/** The TSDB status reports its head range in milliseconds, unlike the rest of the API. */
const msToIso = (v: unknown): string | undefined =>
  typeof v === "number" ? isoTime(v / 1000) : undefined;

export const shapeTsdb = (data: Rec): Rec => {
  const head = isRecord(data.headStats) ? data.headStats : {};
  return {
    head: {
      series: head.numSeries,
      labelPairs: head.numLabelPairs,
      chunks: head.chunkCount,
      ...(msToIso(head.minTime) ? { from: msToIso(head.minTime) } : {}),
      ...(msToIso(head.maxTime) ? { to: msToIso(head.maxTime) } : {}),
    },
    seriesByMetric: pairs(data.seriesCountByMetricName as NameValue[]),
    valuesByLabel: pairs(data.labelValueCountByLabelName as NameValue[]),
    seriesByLabelPair: pairs(data.seriesCountByLabelValuePair as NameValue[]),
    memoryBytesByLabel: pairs(data.memoryInBytesByLabelName as NameValue[]),
  };
};

// ── Metadata ────────────────────────────────────────────────────────────────

export type MetadataEntry = { type: string; help: string; unit: string };

/**
 * One metric can carry several metadata entries when different targets expose
 * it with different help strings. The first is kept and the rest counted,
 * since they are almost always rewordings of the same thing.
 */
export const shapeMetadata = (entries: MetadataEntry[] | undefined): Rec => {
  const [first] = entries ?? [];
  if (!first) return {};
  return {
    type: first.type,
    ...(first.unit ? { unit: first.unit } : {}),
    ...(first.help ? { help: first.help } : {}),
    ...((entries?.length ?? 0) > 1 ? { variants: entries?.length } : {}),
  };
};

/** The suffixes a classic histogram or summary exposes its series under. */
export const SERIES_SUFFIXES = ["_bucket", "_count", "_sum", "_total", "_created"] as const;

/** `http_request_duration_seconds_bucket` → `http_request_duration_seconds`, which is how metadata is keyed. */
export const baseMetricName = (name: string): string => {
  for (const suffix of SERIES_SUFFIXES) {
    if (name.endsWith(suffix)) return name.slice(0, -suffix.length);
  }
  return name;
};
