/**
 * The snapshot server's store (feature-snapshot-protocol.yaml server.snapshot_store): a feature store that
 * follows the repository's raw feature updates, keeps its own copy of the features with their sha, and turns them
 * into a snapshot for each request's context. It is the only place in the SDK that computes a snapshot's sha or
 * assembles a snapshot; the core SDK (and so every client) has neither.
 */
import { createHash } from "node:crypto";

import {
  caToString,
  type ClientContext,
  type ContextAttribute,
  type ContextRecord,
  deletedFeature,
  type FeatureHubConfig,
  type FeatureSnapshot,
  type FeatureState,
  FeatureStateBaseHolder,
  fhLog,
  type InternalFeatureRepository,
  isStoreSource,
  type RawUpdateFeatureListener,
  StrategyAttributeWellKnownNames,
  updatedFeatures,
  xFeatureHubHeader,
} from "featurehub-javascript-core-sdk";

/** a context the protocol does not allow (an object, or a list holding one); a server answers 400 */
export class InvalidContextError extends Error {
  constructor(message: string) {
    super(`invalid context: ${message}`);
    this.name = "InvalidContextError";
  }
}

/**
 * The store has no features to serve: it has had no full set yet, or it refused to attach to a
 * server-evaluated key. A server answers 503.
 */
export class FeatureSnapshotNotReadyError extends Error {
  constructor(message = "the feature snapshot store has no features yet") {
    super(message);
    this.name = "FeatureSnapshotNotReadyError";
  }
}

export interface FeatureSnapshotRequest {
  /** the context to evaluate for; null, undefined and empty all mean no context */
  context?: Record<string, unknown> | null;
  /**
   * With no context: true gives the features as delivered, rollout strategies included, for clients that
   * evaluate locally; false (the default) evaluates them as for an empty context. With a context the features
   * are always evaluated for it. Serving strategies exposes every strategy and its values, so it has to be
   * asked for, and only for trusted clients. A server that leaves it false cannot serve clients that evaluate
   * locally: they send no context, and would get every feature's default value.
   */
  includeStrategies?: boolean;
  /**
   * The time (milliseconds since the epoch) to evaluate at: the current time a DATE or DATETIME attribute
   * uses when the context does not supply it. Without it the store's clock is read once, before anything is
   * evaluated.
   */
  now?: number;
}

/** a snapshot with its ETag, which the server MUST send */
export interface FeatureSnapshotResponse {
  snapshot: FeatureSnapshot;
  etag: string;
}

export interface FeatureSnapshotStoreOptions {
  /** the clock, in milliseconds since the epoch; Date.now by default. Tests may fix it */
  clock?: () => number;
}

const SOURCE = "snapshot-store";
const WELL_KNOWN = Object.values(StrategyAttributeWellKnownNames) as Array<string>;

function isPrimitive(value: unknown): boolean {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    value instanceof Date
  );
}

/**
 * featurehub-protocol.yaml encoding.evaluation_context: null values are skipped; targetingKey or userkey
 * (any case) is the user key; the well-known names are lowercased; anything else, fhubWhenActive included,
 * passes through. A value is a string, number, boolean, date-time or a list of those; anything else is an
 * InvalidContextError.
 */
export function mapEvaluationContext(
  context: Record<string, unknown> | null | undefined,
): ContextRecord {
  const mapped: ContextRecord = {};

  for (const [key, value] of Object.entries(context ?? {})) {
    if (value === null || value === undefined) continue;

    const lower = key.toLowerCase();

    if (
      Array.isArray(value) ? !value.every((v) => v === null || isPrimitive(v)) : !isPrimitive(value)
    ) {
      throw new InvalidContextError(
        `${key} must be a string, number, boolean, date-time or a list of those`,
      );
    }

    const values = Array.isArray(value) ? value.filter((v) => v !== null) : value;

    if (lower === "targetingkey" || lower === "userkey") {
      mapped["userkey"] = caToString(values as ContextAttribute);
    } else if (WELL_KNOWN.includes(lower)) {
      mapped[lower] = values as ContextAttribute;
    } else {
      mapped[key] = values as ContextAttribute;
    }
  }

  return mapped;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * The input of featurehub-protocol.yaml encoding.sha: "<id>:<version>" for each feature, sorted by id
 * (ordinal comparison), joined with "|"; empty for no features.
 */
export function featuresShaInput(features: Iterable<Pick<FeatureState, "id" | "version">>): string {
  return [...features]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => `${f.id}:${Math.trunc(f.version ?? 0)}`)
    .join("|");
}

/**
 * feature-snapshot-protocol.yaml encoding.snapshot_sha: the SHA-256 of the features' SHA input, the form
 * ("sendContext=true" evaluated, "sendContext=false" as delivered) and, for an evaluated snapshot with a
 * context, the context's canonical x-featurehub header.
 */
export function snapshotSha(featuresInput: string, evaluated: boolean, header?: string): string {
  const form = evaluated ? "sendContext=true" : "sendContext=false";
  const withHeader = evaluated && header ? `|${header}` : "";
  return sha256Hex(`${featuresInput}|${form}${withHeader}`);
}

/**
 * feature-snapshot-protocol.yaml encoding.etag: the sha in double quotes. It has no clock part (2.1.0), so a
 * DATE or DATETIME attribute the context does not supply, which uses the current time, can change an evaluated
 * snapshot without changing its ETag (encoding.etag.not_time_aware).
 */
export function snapshotEtag(sha: string): string;
/** @deprecated the ETag is made of the sha alone: the other arguments are not used */
export function snapshotEtag(
  sha: string,
  evaluated: boolean,
  boundaries: ReadonlyArray<number>,
  now: number,
): string;
export function snapshotEtag(sha: string): string {
  return `"${sha}"`;
}

/** @deprecated the ETag has no clock part any more, so there are none: it is always empty */
export function clockBoundaries(_features: Iterable<FeatureState>): Array<number> {
  return [];
}

// the context the strategy matcher reads, as a client context would give it
function evaluationContext(record: ContextRecord): ClientContext {
  return {
    getAttr: (key: string, defaultValue?: ContextAttribute) => record[key] ?? defaultValue,
    defaultPercentageKey: () => caToString(record["session"]) ?? caToString(record["userkey"]),
  } as unknown as ClientContext;
}

/**
 * A feature store that serves snapshots of the repository's features (feature-snapshot-protocol.yaml
 * server.snapshot_store). Create it before the config connects, so it sees FeatureHub's first full set:
 *
 * ```ts
 * const config = new EdgeFeatureHubConfig(url, clientEvaluatedKey);
 * const snapshots = new FeatureSnapshotStore(config);
 * config.init();
 * app.get("/features", featureSnapshotHandler(snapshots));
 * ```
 *
 * The config must use a client-evaluated API key (one containing `*`): with a server-evaluated key the
 * store refuses to attach, and every request gets a not-ready error (503), rather than every client getting
 * the server's own context's values.
 */
export class FeatureSnapshotStore implements RawUpdateFeatureListener {
  private readonly _config: FeatureHubConfig;
  private readonly _clock: () => number;
  // the features by key, as delivered (strategies included)
  private _copy = new Map<string, FeatureState>();
  private _shaInput = "";
  private _ready = false;
  // FeatureHub has sent a full set, so another store's features may be out of date
  private _sourceHasAnswered = false;
  private _attached = false;
  private _handle: number | undefined;
  // the repository it follows, kept: the config refuses to give it out once closed, and closing the
  // repository is what closes the store
  private readonly _repository: InternalFeatureRepository;

  constructor(config: FeatureHubConfig, options: FeatureSnapshotStoreOptions = {}) {
    this._config = config;
    this._clock = options.clock ?? Date.now;
    this._repository = config.repository() as InternalFeatureRepository;
    this.attach();
  }

  private attach() {
    if (
      this._config.sendsContext ??
      (this._config.getApiKeys().length > 0 && !this._config.clientEvaluated())
    ) {
      fhLog.error(
        "[featurehubsdk] FeatureSnapshotStore: refusing to attach - a snapshot server must connect to " +
          "FeatureHub with a client-evaluated API key (one containing *), or to another snapshot server without " +
          "sending the context: otherwise every client would get the server's own context's values",
      );
      return;
    }

    // features a store attached before this one (Redis, say) may already have loaded
    const held = this._repository.featureKeys
      .map((key) => this._repository.hasFeature(key))
      .map((holder) =>
        holder instanceof FeatureStateBaseHolder ? holder.getFeatureState() : undefined,
      )
      .filter((fs): fs is FeatureState => fs !== undefined);
    if (held.length > 0) {
      this.replaceAll(held);
    }

    this._handle = this._repository.registerRawUpdateFeatureListener(this);
    this._attached = true;
  }

  /** reads the store's clock, in milliseconds since the epoch */
  now(): number {
    return this._clock();
  }

  /** the store has had a full set of features (or was seeded with some), so it can serve snapshots */
  get ready(): boolean {
    return this._ready;
  }

  get connected(): boolean {
    return this._attached;
  }

  private changed() {
    const features = [...this._copy.values()];
    this._shaInput = featuresShaInput(features);
  }

  private replaceAll(features: Array<FeatureState>) {
    this._copy = new Map(features.map((f) => [f.key, structuredClone(f)]));
    this._ready = true;
    this.changed();
  }

  /** the repository's own rule, as it is told of updates that it did not apply too */
  private update(features: Array<FeatureState>, fullSet: boolean, source: string) {
    this._copy = updatedFeatures(
      this._copy,
      features.map((f) => structuredClone(f)),
      {
        fullSet,
        fromStore: isStoreSource(source),
        replacesAll: fullSet && source === this._repository.onlySource,
        sourceHasAnswered: this._sourceHasAnswered,
      },
    );
    this.changed();
  }

  processUpdates(features: Array<FeatureState>, source: string): void {
    if (source === SOURCE || !this._attached) return;
    this.update(features, true, source);
    if (!isStoreSource(source)) this._sourceHasAnswered = true;
    this._ready = true;
  }

  processUpdate(feature: FeatureState, source: string): void {
    if (source === SOURCE || !this._attached) return;
    this.update([feature], false, source);
  }

  deleteFeature(feature: FeatureState, source: string): void {
    if (source === SOURCE || !this._attached) return;

    const deleted = deletedFeature(this._copy, feature);
    if (deleted) {
      this._copy.delete(deleted.key);
      this.changed();
    }
  }

  configChanged(): void {
    // nothing depends on the config once attached
  }

  close(): void {
    if (this._handle !== undefined) {
      this._repository.removeRawUpdateFeatureListener(this._handle);
      this._handle = undefined;
    }
    this._attached = false;
    this._ready = false;
    this._copy = new Map();
    this._shaInput = "";
  }

  // what a request asks for: the mapped context, whether it is evaluated, its sha and its ETag
  private prepare(request: FeatureSnapshotRequest) {
    const context = mapEvaluationContext(request.context);
    if (!this._ready) {
      throw new FeatureSnapshotNotReadyError();
    }

    const header = xFeatureHubHeader(context);
    const evaluated = header.length > 0 || request.includeStrategies !== true;
    const sha = snapshotSha(this._shaInput, evaluated, header);

    return { context, evaluated, sha, etag: snapshotEtag(sha) };
  }

  /**
   * The ETag the request's snapshot would have (feature-snapshot-protocol.yaml
   * server.endpoint.conditional_requests), without evaluating anything: for the If-None-Match check.
   */
  etag(request: FeatureSnapshotRequest = {}): string {
    return this.prepare(request).etag;
  }

  /**
   * The request's snapshot and its ETag (feature-snapshot-protocol.yaml server.snapshot_api): evaluated for
   * the context or, with no context, as for an empty context unless includeStrategies asks for the features
   * as delivered. Value interceptors are not applied. The clock is read once, before evaluating, unless the
   * request gives the time to evaluate at.
   *
   * Throws InvalidContextError for a context the protocol does not allow (answer 400), and
   * FeatureSnapshotNotReadyError before the store has features (answer 503).
   */
  featureSnapshot(request: FeatureSnapshotRequest = {}): FeatureSnapshotResponse {
    const now = request.now ?? this._clock();
    const { context, evaluated, sha, etag } = this.prepare(request);
    const copy = [...this._copy.values()];

    if (!evaluated) {
      return { snapshot: { sha, features: copy.map((f) => structuredClone(f)) }, etag };
    }

    const repository = this._repository;
    const ctx = evaluationContext(context);
    const features: Array<FeatureState> = [];

    for (const held of copy) {
      // the repository's own answer for the feature, which it may have deleted meanwhile
      const holder = repository.hasFeature(held.key);
      const fs = holder instanceof FeatureStateBaseHolder ? holder.getFeatureState() : undefined;
      if (fs === undefined) continue;

      const strategies = fs.strategies ?? [];
      const applied =
        strategies.length > 0 ? repository.apply(strategies, fs.key, fs.id, ctx, now) : undefined;

      const evaluatedFeature: FeatureState = {
        id: fs.id,
        key: fs.key,
        version: fs.version,
        type: fs.type,
        value:
          applied === undefined
            ? fs.value
            : applied.matched
              ? (applied.value as unknown)
              : fs.value,
        v: applied === undefined ? (fs.v ?? null) : applied.matched ? applied.strategyId : null,
      } as FeatureState;
      if (fs.l !== undefined) evaluatedFeature.l = fs.l;
      if (fs.fp !== undefined && fs.fp !== null) evaluatedFeature.fp = { ...fs.fp };
      if (fs.environmentId !== undefined) evaluatedFeature.environmentId = fs.environmentId;

      features.push(evaluatedFeature);
    }

    return { snapshot: { sha, features }, etag };
  }
}
