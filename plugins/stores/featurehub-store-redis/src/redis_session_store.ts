import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  type FeatureHubConfig,
  type FeatureState,
  fhLog,
  type InternalFeatureRepository,
  type RawUpdateFeatureListener,
  SSEResultState,
} from "featurehub-javascript-core-sdk";
import {
  createClient,
  createCluster,
  type RedisClientOptions,
  type RedisClusterOptions,
  WatchError,
} from "redis";

const REDIS_STORE_SOURCE = "redis-store";

// only FeatureHub's own features are shared: not those this store loaded, nor another store's (a local YAML file,
// say)
const STORE_SOURCES = new Set([
  REDIS_STORE_SOURCE,
  "local-yaml-store",
  "local-session-store",
  "memcache-store",
]);

export interface RedisSessionStoreOptions {
  /** Key prefix for all FeatureHub state in Redis (default: "featurehub") */
  prefix?: string;
  /** Milliseconds to wait before retrying a write that conflicted with another, or was interrupted (default: 500) */
  backoffTimeout?: number;
  /** Maximum number of write attempts before giving up (default: 10) */
  retryUpdateCount?: number;
  /** How often (in seconds) to poll Redis for external changes (default: 300) */
  refreshTimeout?: number;
  /** don't do an immediate init (default: false) */
  delayInit?: boolean;
}

const DEFAULTS: Required<RedisSessionStoreOptions> = {
  prefix: "featurehub",
  backoffTimeout: 500,
  retryUpdateCount: 10,
  refreshTimeout: 300,
  delayInit: false,
};

// Minimal structural interface covering what we actually call on both single-node and cluster clients.
interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  connect(): Promise<unknown>;
  close(): Promise<unknown>;
  /** Disconnect at once, failing the commands that are waiting. */
  destroy(): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
  on(event: "ready", listener: () => void): unknown;
  /** Stays true while the client is trying to reconnect. */
  isOpen: boolean;
  /** A cluster client does not have it. */
  isReady?: boolean;
}

// Extended interface for single-node clients that support WATCH/MULTI/EXEC.
interface RedisTransactionLike {
  set(key: string, value: string): this;
  exec(): Promise<Array<unknown> | null>;
}

interface RedisSingleNodeLike extends RedisLike {
  watch(key: string): Promise<unknown>;
  unwatch(): Promise<unknown>;
  multi(): RedisTransactionLike;
}

abstract class RedisSessionStoreBase implements RawUpdateFeatureListener {
  protected readonly _config: FeatureHubConfig;
  protected _client!: RedisLike;
  protected _isCluster = false;

  private readonly _prefix: string;
  private readonly _backoffTimeout: number;
  private readonly _retryCount: number;
  private readonly _refreshTimeout: number;
  private _timer: ReturnType<typeof setInterval> | undefined;
  // of the features last read from Redis or written there; undefined if the repository does not have all of those, so
  // that the next refresh gives it them
  private _lastSha: string | undefined;
  // the features last read from Redis or written there: what the features missing from a full set are judged against
  private _lastFeatures: FeatureState[] | undefined;
  private _active = false;
  private _closed = false;
  private _init: Promise<void> | undefined;
  // kept, as the config refuses to give it out once closed
  private _repository: InternalFeatureRepository | undefined;
  private _listener: number | undefined;
  // every Redis operation, run one at a time and in order
  private _queue: Promise<unknown> = Promise.resolve();

  /**
   * The features this process has, from FeatureHub or Redis, whether or not they have reached Redis: undefined until
   * there has been a full set. Kept from before the connection to Redis is made, as FeatureHub may answer first and
   * only sends a full set once.
   */
  private _known: FeatureState[] | undefined;
  /** FeatureHub's features that could not be written, which a refresh must not take from the repository */
  private _unwritten: FeatureState[] = [];
  /**
   * Features FeatureHub no longer has that could not be removed from Redis, as they were last seen: a refresh must not
   * bring them back, and the next write removes them. One stored since with a newer version has been made again.
   */
  private _unremoved: FeatureState[] = [];
  /** what the write being tried has found in Redis to remove, which can be newer than this process knew of */
  private _removing: FeatureState[] = [];
  /** how many of FeatureHub's updates are waiting to be written */
  private _pending = 0;
  /** connected, so updates are queued to be written; until then only _known follows them */
  private _attached = false;

  protected constructor(config: FeatureHubConfig, options?: Partial<RedisSessionStoreOptions>) {
    this._config = config;
    this._prefix = options?.prefix ?? DEFAULTS.prefix;
    this._backoffTimeout = options?.backoffTimeout ?? DEFAULTS.backoffTimeout;
    this._retryCount = options?.retryUpdateCount ?? DEFAULTS.retryUpdateCount;
    this._refreshTimeout = options?.refreshTimeout ?? DEFAULTS.refreshTimeout;
  }

  // ── key derivation ───────────────────────────────────────────────────────

  private _featuresKey(): string {
    return `${this._prefix}_${this._config.environmentId}`;
  }

  private _shaKey(): string {
    return `${this._prefix}_${this._config.environmentId}_sha`;
  }

  // ── SHA256 ───────────────────────────────────────────────────────────────

  private _computeSha(features: FeatureState[]): string {
    // ordered by code unit: every SDK has to compute the same sha, whatever its locale
    const input = features
      .slice()
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((f) => `${f.id}:${Math.trunc(f.version ?? 0)}`)
      .join("|");
    return createHash("sha256").update(input).digest("hex");
  }

  // ── Redis helpers ────────────────────────────────────────────────────────

  private async _readFeaturesFromRedis(): Promise<FeatureState[] | null> {
    const raw = await this._client.get(this._featuresKey());
    if (!raw) {
      fhLog.trace("[featurehubsdk] no features found in redis source");
      return null;
    }
    try {
      const features = JSON.parse(raw);
      return Array.isArray(features) ? (features as FeatureState[]) : null;
    } catch {
      return null;
    }
  }

  // ── merging ──────────────────────────────────────────────────────────────

  /**
   * What Redis holds without the removed ids, then each incoming feature that is newer than the copy there, or not
   * there. A feature only in Redis was written by another process, and is kept.
   */
  private _mergeFeatures(
    incoming: FeatureState[],
    existing: FeatureState[],
    removed: Set<string>,
  ): FeatureState[] {
    const merged = new Map(existing.filter((f) => !removed.has(f.id)).map((f) => [f.id, f]));
    for (const f of incoming) {
      const held = merged.get(f.id);
      if (held === undefined || (f.version ?? -1) > (held.version ?? -1)) {
        merged.set(f.id, f);
      }
    }
    return Array.from(merged.values());
  }

  private _sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ── write helper (optimistic locking for single-node, plain write for cluster) ──

  /**
   * Merges the incoming features into what Redis holds, without the features whose ids are in removed. It throws a
   * WatchError if another process writes at the same time.
   */
  private async _storeFeatures(
    incoming: FeatureState[],
    removed: Set<string> = new Set(),
  ): Promise<void> {
    const singleNode = this._isCluster ? undefined : (this._client as RedisSingleNodeLike);

    await singleNode?.watch(this._shaKey());

    const currentSha = await this._client.get(this._shaKey());
    const held = currentSha === null ? null : await this._readFeaturesFromRedis();
    const stored = held && this._withoutUnremoved(held);
    this._removing.push(...(held ?? []).filter((f) => removed.has(f.id)));
    // an update may be the first to find that Redis has lost them, so the whole set is written
    const existing = stored ?? this._known ?? this._lastFeatures;
    if (!existing) {
      // never a lone feature as the whole set: a process that starts later would take it for every feature
      await singleNode?.unwatch();
      return;
    }
    const features = this._mergeFeatures(incoming, existing, removed);
    const sha = this._computeSha(features);

    // the sha can outlive the features it is for
    if (stored !== null && currentSha === sha) {
      await singleNode?.unwatch();
    } else {
      const encoded = JSON.stringify(features);
      fhLog.trace(`[featurehubsdk] writing ${features.length} features to redis`);

      if (singleNode) {
        const result = await singleNode
          .multi()
          .set(this._shaKey(), sha)
          .set(this._featuresKey(), encoded)
          .exec();
        // null: another process wrote since the WATCH, as with a WatchError
        if (result === null) throw new WatchError();
      } else {
        // the sha last, so a process that sees it change finds the features it is for
        await this._client.set(this._featuresKey(), encoded);
        await this._client.set(this._shaKey(), sha);
      }
    }

    // merged with what another process wrote, it may have features that the repository does not
    this._lastSha = this._known && this._computeSha(this._known) === sha ? sha : undefined;
    this._lastFeatures = features;
    this._unremoved = [];
    // those written since, as they are or newer
    this._unwritten = this._unwritten.filter(
      (f) => !features.some((w) => w.id === f.id && (w.version ?? -1) >= (f.version ?? -1)),
    );
  }

  /** Runs an operation after those before it have finished, whether or not they failed. */
  private _enqueue(what: string, operation: () => Promise<void>): Promise<boolean> {
    const result = this._queue.then(() => this._attempt(what, operation));
    this._queue = result;
    return result;
  }

  /**
   * Runs an operation until it succeeds, from the start each time: another process may write at the same time, or the
   * connection drop, which fails the commands in flight. Commands sent while the client is reconnecting wait for it.
   * Returns whether it succeeded.
   */
  private async _attempt(what: string, operation: () => Promise<void>): Promise<boolean> {
    let error: unknown;

    for (let attempt = 0; attempt < this._retryCount; attempt++) {
      if (attempt > 0) await this._sleep(this._backoffTimeout);
      try {
        await operation();
        return true;
      } catch (e) {
        error = e;
        // disconnected for good, so it cannot succeed
        if (!this._client.isOpen) break;
      }
    }

    fhLog.error(
      this._client.isOpen
        ? `RedisSessionStore: ${what} exhausted its retries — giving up`
        : `RedisSessionStore: ${what} was not finished before disconnecting`,
      error,
    );
    return false;
  }

  // ── startup load and periodic refresh ───────────────────────────────────

  private async _refreshFromRedis(): Promise<void> {
    const currentSha = await this._client.get(this._shaKey());
    // a refresh only reads. If Redis has lost the features, FeatureHub's next update writes them: written from
    // here, a process that had been disconnected could bring back features deleted meanwhile
    if (currentSha === null || currentSha === this._lastSha) return;

    const features = await this._readFeaturesFromRedis();
    if (features) {
      // the repository tells its listeners of an update only after it has made it: let it finish, so that _pending
      // counts every update it has had
      await nextTurn();
      this._lastFeatures = features;
      // FeatureHub has sent something newer, which these would replace. Writing it finds whether they have anything
      // the repository does not
      if (this._pending > 0) {
        // it was not a full set, so the repository still needs these: as soon as the write is done
        if (!this._known) void this._enqueue("refresh", () => this._refreshFromRedis());
        return;
      }
      this._known = this._mergeFeatures(
        this._unwritten,
        this._withoutUnremoved(features),
        new Set(),
      );
      this._repository?.notify(SSEResultState.Features, this._known, REDIS_STORE_SOURCE);
    }
    this._lastSha = currentSha;
  }

  // ── async handlers for RawUpdateFeatureListener callbacks ───────────────

  private async _handleProcessUpdates(features: FeatureState[]): Promise<void> {
    await this._storeFeatures(features, new Set(this._missingFrom(features).map((f) => f.id)));
  }

  /**
   * The features this process last saw in Redis that a full set leaves out, so FeatureHub no longer has them. One
   * another process has added since is not among them, so it is kept.
   */
  private _missingFrom(features: FeatureState[]): FeatureState[] {
    const ids = new Set(features.map((f) => f.id));
    return (this._lastFeatures ?? []).filter((f) => !ids.has(f.id));
  }

  private _withoutUnremoved(features: FeatureState[]): FeatureState[] {
    return features.filter(
      (f) =>
        !this._unremoved.some((u) => this._isSame(f, u) && (f.version ?? -1) <= (u.version ?? -1)),
    );
  }

  /** by id if there is one: a feature made again with the same key has a new id, and is another feature */
  private _isSame(f: FeatureState, deleted: FeatureState): boolean {
    return deleted.id ? f.id === deleted.id : f.key === deleted.key;
  }

  private async _handleDeleteFeature(feature: FeatureState): Promise<void> {
    const stored = await this._readFeaturesFromRedis();
    const removed = (stored ?? this._lastFeatures ?? []).filter((f) => this._isSame(f, feature));
    // if Redis has lost them all, the rest are written
    if (removed.length > 0 || stored === null) {
      await this._storeFeatures([], new Set(removed.map((f) => f.id)));
    }
  }

  // ── public API ────────────────────────────────────────────────────────────

  /**
   * Connect to Redis, rehydrate the repository from any stored state, and start the
   * refresh timer. Must be awaited before the store is operational. Calling it again does nothing more, unless it
   * failed.
   */
  init(): Promise<void> {
    this._init ??= this._attach().catch((e) => {
      this._init = undefined;
      throw e;
    });
    return this._init;
  }

  /** init() for a constructor, which has no caller to tell: without the store, features still come from FeatureHub */
  protected _initInBackground(): void {
    this.init().catch((e) => {
      fhLog.error("RedisSessionStore: could not initialise, carrying on without the store", e);
    });
  }

  private async _attach(): Promise<void> {
    if (this._config.getApiKeys().length === 0) {
      fhLog.error(
        "RedisSessionStore: refusing to initialise — there is no API key, and the keys in Redis are named by its " +
          "environment.",
      );
      return;
    }

    if (!this._config.clientEvaluated()) {
      fhLog.error(
        "RedisSessionStore: refusing to initialise — config uses server-evaluated API keys. " +
          "Sharing feature state in Redis across server-evaluated contexts can produce " +
          "incorrect values for different evaluation contexts.",
      );
      return;
    }

    // before connecting, or FeatureHub's full set could come and go unseen. Still registered if connecting fails,
    // for when init() is called again
    if (this._listener === undefined && !this._closed) {
      this._repository = this._config.repository() as InternalFeatureRepository;
      this._listener = this._repository.registerRawUpdateFeatureListener(this);
    }

    if (!this._client.isOpen) {
      fhLog.trace("connecting to redis");
      try {
        await this._client.connect();
      } catch (e) {
        // it is left open, and could not be connected again
        if (this._client.isOpen) this._client.destroy();
        throw e;
      }
      fhLog.trace("connected to redis");
    }

    if (this._closed) {
      // while it was connecting, when there was nothing to disconnect
      await this._disconnect();
      return;
    }

    // Without a listener, losing the connection ends the process; with one the client reconnects. It is added once
    // connected, so that init() fails if Redis cannot be reached rather than waiting for it
    this._client.on("error", (e) => {
      fhLog.error("RedisSessionStore: redis connection error", e);
      if (this._closed) this._abandon();
    });
    this._client.on("ready", () => {
      if (!this._closed) void this._enqueue("refresh", () => this._refreshFromRedis());
    });

    // queued, so that it comes before any update that arrives meanwhile
    this._attached = true;
    const known = this._known;
    const loaded = this._enqueue("initial load", () => this._refreshFromRedis());
    if (known) {
      await this._write(
        "initial write",
        known,
        () => this._handleProcessUpdates(known),
        () => this._missingFrom(known),
      );
    } else {
      await loaded;
    }

    if (this._closed) return;

    this._timer = setInterval(
      () => void this._enqueue("refresh timer", () => this._refreshFromRedis()),
      this._refreshTimeout * 1000,
    );

    this._active = true;
  }

  private async _disconnect(): Promise<void> {
    if (this._client.isOpen) {
      await this._client.close();
    }
  }

  // closed while the connection is down: what is waiting cannot be written, and must not keep the process running
  private _abandon(): void {
    if (this._client.isOpen && this._client.isReady === false) {
      this._client.destroy();
    }
  }

  get connected(): boolean {
    return this._active && (this._client.isReady ?? this._client.isOpen);
  }

  /**
   * Stop following the repository, and disconnect from Redis once the updates already received are written, or at once
   * if the connection is down. A closed store cannot be used again.
   */
  close(): void {
    if (this._closed) return;
    this._closed = true;
    this._active = false;
    if (this._listener !== undefined) {
      this._repository?.removeRawUpdateFeatureListener(this._listener);
      this._listener = undefined;
    }
    if (this._timer !== undefined) {
      clearInterval(this._timer);
      this._timer = undefined;
    }
    // when it is still connecting, init() disconnects
    if (this._attached) this._abandon();
    void this._enqueue("close", () => this._disconnect());
  }

  configChanged(): void {
    // no-op — environmentId is derived from the config key which doesn't change
  }

  // ── RawUpdateFeatureListener ─────────────────────────────────────────────

  processUpdates(features: FeatureState[], source: string): void {
    if (!this._follows(source)) return;
    const before = this._known ?? [];
    this._known = features;
    this._unwritten = [];
    this._unremoved = this._unremoved.filter((u) => !features.some((f) => this._isSame(f, u)));
    void this._write(
      "processUpdates",
      features,
      () => this._handleProcessUpdates(features),
      // FeatureHub may have sent a newer version than Redis was last seen to have
      () => [
        ...this._missingFrom(features),
        ...before.filter((f) => !features.some((k) => this._isSame(k, f))),
      ],
    );
  }

  processUpdate(feature: FeatureState, source: string): void {
    if (!this._follows(source)) return;
    if (this._known) this._known = this._mergeFeatures([feature], this._known, new Set());
    this._unremoved = this._unremoved.filter((u) => !this._isSame(feature, u));
    void this._write("processUpdate", [feature], () => this._storeFeatures([feature]));
  }

  deleteFeature(feature: FeatureState, source: string): void {
    if (!this._follows(source)) return;
    const seen = [...(this._known ?? []), ...(this._lastFeatures ?? [])].filter((f) =>
      this._isSame(f, feature),
    );
    this._known = this._known?.filter((f) => !this._isSame(f, feature));
    this._unwritten = this._unwritten.filter((f) => !this._isSame(f, feature));
    void this._write(
      "deleteFeature",
      [],
      () => this._handleDeleteFeature(feature),
      () => [feature, ...seen],
    );
  }

  private _follows(source: string): boolean {
    return !STORE_SOURCES.has(source) && !this._closed;
  }

  private async _write(
    what: string,
    features: FeatureState[],
    operation: () => Promise<void>,
    removed: () => FeatureState[] = () => [],
  ): Promise<void> {
    // until it is attached, what is known is written once it is
    if (!this._attached) return;
    this._pending++;
    const written = await this._enqueue(what, operation);
    this._pending--;
    const removing = this._removing;
    this._removing = [];
    if (!written) {
      // not what FeatureHub has deleted since
      const held = features.filter((f) => this._known?.some((k) => k.id === f.id) ?? true);
      this._unwritten = this._mergeFeatures(held, this._unwritten, new Set());
      // nor what FeatureHub has sent again since
      this._unremoved.push(
        ...[...removed(), ...removing].filter((u) => !this._known?.some((k) => this._isSame(k, u))),
      );
    }
  }
}

// ── Concrete subclasses ───────────────────────────────────────────────────────

/** Connect using a Redis URL string, e.g. `"redis://localhost:6379"`. */
export class RedisSessionStoreUrl extends RedisSessionStoreBase {
  constructor(url: string, config: FeatureHubConfig, options?: Partial<RedisSessionStoreOptions>) {
    super(config, options);
    this._client = createClient({ url }) as unknown as RedisLike;
    this._isCluster = false;
    if (!options?.delayInit) {
      this._initInBackground();
    }
  }
}

/** Connect using a `RedisClientOptions` object (TLS, password, socket, etc.). */
export class RedisSessionStoreClient extends RedisSessionStoreBase {
  constructor(
    clientOptions: RedisClientOptions,
    config: FeatureHubConfig,
    options?: Partial<RedisSessionStoreOptions>,
  ) {
    super(config, options);
    this._client = createClient(clientOptions) as unknown as RedisLike;
    this._isCluster = false;
    if (!options?.delayInit) {
      this._initInBackground();
    }
  }
}

/** Connect to a Redis Cluster. WATCH/MULTI are skipped; writes are non-atomic: a GET, then sequential SETs. */
export class RedisSessionStoreCluster extends RedisSessionStoreBase {
  constructor(
    clusterOptions: RedisClusterOptions,
    config: FeatureHubConfig,
    options?: Partial<RedisSessionStoreOptions>,
  ) {
    super(config, options);
    this._client = createCluster(clusterOptions) as unknown as RedisLike;
    this._isCluster = true;
    if (!options?.delayInit) {
      this._initInBackground();
    }
  }
}
