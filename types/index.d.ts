/**
 * Type declarations for @sixty-sh/node.
 *
 * Hand-written rather than generated: the source is plain JavaScript on purpose
 * (the agent is loaded into other people's production processes, and a build
 * step between what is reviewed and what runs there is a liability). These
 * declarations are the contract consumers compile against.
 *
 * Deliberately free of any dependency on @types/node: binary values are typed
 * as Uint8Array, which Node's Buffer extends. Requiring @types/node would make
 * this package fail to compile in a project that does not already have it, in
 * order to describe a return value callers almost never inspect.
 */

/** The `pg` module object — `import pg from 'pg'`. Structural on purpose so
 *  this package never has to depend on @types/pg. */
export interface PgModuleLike {
  Client: { prototype: { query: (...args: any[]) => any } };
}

export interface InitOptions {
  /**
   * The application's own `pg` module.
   *
   * Strongly recommended in a workspace. Package managers that symlink
   * (pnpm, yarn PnP) can give the agent a different copy of `pg` than the one
   * the application imported, in which case instrumentation patches a real
   * prototype to no effect and no queries are ever reported.
   */
  pg?: PgModuleLike | null;

  /** Defaults to `process.env.DRIFT_API_KEY`. Without one the agent is inert. */
  apiKey?: string | null;
  /** Collector base URL. Defaults to `DRIFT_ENDPOINT`. */
  endpoint?: string;
  /** Defaults to `DRIFT_SERVICE`, then the nearest package.json name. */
  service?: string;
  /** Defaults to `DRIFT_ENV`, then `NODE_ENV`, then `'development'`. */
  environment?: string;
  /**
   * Release identifier. Defaults to `DRIFT_RELEASE`, then to whichever of
   * Vercel/Render/Railway/Heroku/GitHub Actions/Fly is present. This is what
   * anchors before/after comparisons to a deploy rather than to wall time.
   */
  release?: string;

  /** How often aggregates are flushed, in ms. Default 15000. */
  flushIntervalMs?: number;
  /** Fraction of uneventful traces retained as exemplars. Default 0.05. */
  sampleRate?: number;
  /** Traces slower than this are always retained. Default 1000ms. */
  slowTraceMs?: number;
  /** Estimate serialized result sizes. Default true. */
  measurePayloadBytes?: boolean;
  /** Request URLs the agent should ignore entirely. */
  ignoreUrls?: RegExp[];
  debug?: boolean;
  /** Where the agent reports its own problems. Defaults to console.warn. */
  onWarn?: (message: string) => void;
}

export interface Agent {
  /** Flush pending aggregates and exemplars immediately. */
  flush: () => Promise<void>;
  /** Whether node-postgres was successfully instrumented. */
  pgLoaded: boolean;
  /** Whether inbound HTTP was successfully instrumented. */
  httpLoaded: boolean;
}

/**
 * Start the agent. Safe to call more than once; later calls return the existing
 * agent. Returns null when no API key is configured, which is a supported inert
 * state rather than an error.
 */
export function init(options?: InitOptions): Agent | null;

/**
 * Wrap a function so its calls become tracked operations, with any database
 * queries beneath them attributed to it. The build transform emits these; call
 * it directly for code the transform cannot see.
 */
export function traceFunction<F extends (...args: any[]) => any>(name: string, fn: F): F;

/** Lower-level form used by the build transform. */
export function wrap<F extends (...args: any[]) => any>(
  name: string,
  meta: { file?: string; line?: number },
  fn: F,
): F;

/** Attach a value to the currently active span. */
export function annotate(key: string, value: unknown): void;

/**
 * Report the framework's route pattern for the current request, so `/users/42`
 * and `/users/43` collapse to one operation instead of thousands.
 */
export function setRoute(route: string): void;

/** Strip literals from a SQL statement. Runs in-process; raw SQL is never sent. */
export function normalizeSql(sql: string): string;
/** Short display name for a normalized statement, e.g. `select:orders`. */
export function sqlOperationName(normalized: string): string;
/** Collapse identifier-looking path segments, e.g. `/users/42` -> `/users/:id`. */
export function templatePath(pathname: string): string;
export function fingerprint(kind: string, name: string, extra?: string): Uint8Array;

export interface HistogramBin {
  lo: number;
  hi: number;
  count: number;
}

/** Quantile sketch with relative-error guarantees and lossless merges. */
export class DDSketch {
  constructor(alpha?: number);
  readonly count: number;
  readonly sum: number;
  readonly min: number;
  readonly max: number;
  readonly mean: number | null;
  add(value: number, count?: number): this;
  merge(other: DDSketch): this;
  quantile(q: number): number | null;
  histogram(bins?: number, range?: { min?: number; max?: number }): HistogramBin[];
  toBuffer(): Uint8Array;
  static fromBuffer(buf: Uint8Array | null | undefined): DDSketch;
  static mergeBuffers(buffers: Array<Uint8Array | null | undefined>): DDSketch;
}
