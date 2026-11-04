export class PrometheusApiError extends Error {
  // `string`, not the literal, so a subclass can override it.
  override readonly name: string = "PrometheusApiError";
  /** HTTP status, or 0 when no response arrived at all (DNS, TLS, timeout). */
  readonly status: number;
  /**
   * Prometheus's own classification from the error envelope: `bad_data` (the
   * PromQL or a parameter is wrong), `execution` (the query ran and failed,
   * e.g. too many samples), `timeout`, `canceled`, `internal`, `unavailable`.
   */
  readonly errorType: string | undefined;
  /**
   * What to do about it, kept separate from `message`: the message says what
   * happened, the remedy is the half a model should act on, and fail() lifts it
   * to a top-level field so it is not buried inside the upstream envelope.
   */
  readonly remedy: string | undefined;
  readonly errors: unknown;

  constructor(
    message: string,
    opts: { status: number; errorType?: string; remedy?: string; errors?: unknown },
  ) {
    super(message);
    this.status = opts.status;
    this.errorType = opts.errorType;
    this.remedy = opts.remedy;
    this.errors = opts.errors;
  }
}
