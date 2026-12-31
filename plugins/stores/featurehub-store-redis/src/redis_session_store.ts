import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  type FeatureHubConfig,
  type FeatureState,
  fhLog,
  type InternalFeatureRepository,
  InvalidConfigurationError,
  type RawUpdateFeatureListener,
  readStoredFeatures,
  SSEResultState,
} from "featurehub-javascript-core-sdk";
import {
  createClient,
  createCluster,
  ErrorReply,
  type RedisClientOptions,
  type RedisClusterOptions,
  WatchError,
} from "redis";

const REDIS_STORE_SOURCE = "redis-store";

/**
 * An error without what must not be logged: one for a URL that is not valid has the URL in it, with its password, and
 * one Redis answers with can repeat the command it was sent, AUTH and its password included. Of that only the code is
 * kept, such as ERR or WRONGPASS.
 */
function withoutSecrets(e: unknown): unknown {
  if (e instanceof ErrorReply) {
    return new Error(`Redis refused a command: ${/^[A-Z]+(?= )/.exec(e.message)?.[0] ?? "ERR"}`);
  }
  return (e as { input?: unknown } | undefined)?.input === undefined
    ? e
    : new InvalidConfigurationError("the Redis URL is not valid");
}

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
  /** How often (in seconds) to poll Redis for external changes (default: 300, or 5 with a read-only config) */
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

// with a read-only config it is how long a change takes to arrive, as nothing else brings one
const READ_ONLY_REFRESH_TIMEOUT = 5;

// how long a closed store waits for a cluster to take what is still to be written
const CLUSTER_CLOSE_LIMIT_MS = 5000;

// setInterval takes no longer, and would otherwise run without pause
const LONGEST_TIMER_MS = 2 ** 31 - 1;

// Minimal structural interface covering what we actually call on both single-node and cluster clients.
interface RedisLike {
  get(key: string): Promise<string | null>;
  mGet(keys: string[]): Promise<Array<string | null>>;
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
  protected readonly _client: RedisLike;
  protected readonly _isCluster: boolean;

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
  /**
   * Once what FeatureHub sent before the first read has been written, or a read has shown that there was none: until
   * then every operation tries that write first.
   */
  private _firstWriteDone = false;
  /**
   * The features last seen in Redis, if only by a write that then failed. Those another process has added are not what
   * a full set's missing features are judged against, which is _lastFeatures
   */
  private _seen: FeatureState[] | undefined;
  /** Redis had no features when it was first read, so any there since are another process's, and are not removed */
  private _foundEmpty = false;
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
  /** the features as FeatureHub has sent them to this process, by id */
  private readonly _sent = new Map<string, FeatureState>();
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
  /** the client has been given its listeners */
  private _listening = false;
  /**
   * The config gets its features from this store alone, so it only reads, and writes nothing the repository tells it
   * (feature-store.yaml read_only)
   */
  private readonly _readOnly: boolean;
  /** the read in progress in read-only mode, as one can take longer than the time between them */
  private _reading: Promise<void> | undefined;

  protected constructor(
    config: FeatureHubConfig,
    options: Partial<RedisSessionStoreOptions> | undefined,
    createRedis: () => RedisLike,
    isCluster = false,
  ) {
    this._config = config;
    this._prefix = options?.prefix ?? DEFAULTS.prefix;
    this._backoffTimeout = options?.backoffTimeout ?? DEFAULTS.backoffTimeout;
    // reads and writes are always tried once
    this._retryCount = Math.max(1, (options?.retryUpdateCount ?? DEFAULTS.retryUpdateCount) || 0);
    this._readOnly = config.isReadOnly === true;
    this._refreshTimeout =
      options?.refreshTimeout ??
      (this._readOnly ? READ_ONLY_REFRESH_TIMEOUT : DEFAULTS.refreshTimeout);

    if (!Number.isFinite(this._refreshTimeout) || this._refreshTimeout <= 0) {
      throw new InvalidConfigurationError(
        `refreshTimeout is ${this._refreshTimeout}: it must be more than 0 seconds`,
      );
    }

    // it throws if what it is given is invalid, and then the config must not be left with half a store
    try {
      this._client = createRedis();
    } catch (e) {
      throw withoutSecrets(e);
    }
    this._isCluster = isCluster;

    if (this._readOnly) config.addReadOnlyStore?.(this);
    if (!options?.delayInit) this._initInBackground();
  }

  private get _refreshIntervalMs(): number {
    return Math.min(this._refreshTimeout * 1000, LONGEST_TIMER_MS);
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
    const features = this._parseFeatures(await this._client.get(this._featuresKey()));
    if (features) this._seen = features;
    return features;
  }

  private _parseFeatures(raw: string | null | undefined): FeatureState[] | null {
    if (!raw) {
      fhLog.trace("[featurehubsdk] no features found in redis source");
      return null;
    }
    try {
      return readStoredFeatures(JSON.parse(raw)) ?? null;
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
   *
   * @param received - features this process has had that FeatureHub no longer has, which may never have been written:
   * they are removed too, unless the stored copy is newer, as that one has been made again
   */
  private async _storeFeatures(
    incoming: FeatureState[],
    removedIds: Set<string> = new Set(),
    received: FeatureState[] = [],
  ): Promise<void> {
    const singleNode = this._isCluster ? undefined : (this._client as RedisSingleNodeLike);

    await singleNode?.watch(this._shaKey());

    const currentSha = await this._client.get(this._shaKey());
    const held = currentSha === null ? null : await this._readFeaturesFromRedis();
    const stored = held && this._withoutUnremoved(held);
    const removed = new Set(removedIds);
    for (const f of held ?? []) {
      if (received.some((r) => r.id === f.id && (f.version ?? -1) <= (r.version ?? -1))) {
        removed.add(f.id);
      }
    }
    this._removing.push(...(held ?? []).filter((f) => removed.has(f.id)));
    // an update may be the first to find that Redis has lost them, so the whole set is written
    const existing = stored ?? this._whatRedisHad();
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

  /**
   * What to write again if Redis has lost the features: what it last had, so as not to bring back what another process
   * removed, with FeatureHub's updates that could not be written. Before anything was read, what FeatureHub has sent.
   */
  private _whatRedisHad(): FeatureState[] | undefined {
    const had = this._lastFeatures ?? this._seen;
    return had
      ? this._mergeFeatures(this._unwritten, this._asSent(this._withoutUnremoved(had)), new Set())
      : this._known;
  }

  /**
   * If Redis could not be read when the store was attached, the first operation that can does what attaching would have:
   * writes what FeatureHub has sent, without the stored features its full set leaves out. If that write is given up, the
   * next operation, a refresh included, tries it again (feature-store.yaml redis_store.attach.on_error).
   */
  private async _attachLate(): Promise<void> {
    if (!this._firstWriteDone && this._known) {
      await this._handleProcessUpdates(this._known);
    }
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
      withoutSecrets(error),
    );
    return false;
  }

  // ── startup load and periodic refresh ───────────────────────────────────

  private async _refreshFromRedis(): Promise<void> {
    if (this._pending === 0) {
      try {
        await this._attachLate();
      } finally {
        // only of use to an update's write: this one knows what to remove each time
        this._removing = [];
      }
    }
    const currentSha = await this._client.get(this._shaKey());
    if (currentSha === null) {
      await this._fillIfNeverFilled();
      return;
    }
    if (currentSha === this._lastSha) return;

    const features = await this._readFeaturesFromRedis();
    if (!features) {
      await this._fillIfNeverFilled();
    } else {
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
        this._asSent(this._withoutUnremoved(features)),
        new Set(),
      );
      this._firstWriteDone = true;
      this._repository?.notify(SSEResultState.Features, this._known, REDIS_STORE_SOURCE);
      // not if they could not be read, as they may be repaired with the same sha
      this._lastSha = currentSha;
    }
  }

  /**
   * A refresh that finds no features only reads: if Redis has lost them, FeatureHub's next update writes them. Written
   * from here, a process that had been disconnected could bring back features deleted meanwhile. The exception is when
   * this process has never seen any there, and has a full set whose write was given up: without it Redis stays empty
   * until FeatureHub next has a change (feature-store.yaml redis_store.attach.on_error.never_filled).
   */
  private async _fillIfNeverFilled(): Promise<void> {
    this._foundEmpty = true;
    if (this._lastFeatures || this._seen) return;
    // there was nothing to write when it was first read, so a set that comes later removes only what it was seen to
    if (!this._known) this._firstWriteDone = true;
    // an update that is waiting writes the whole set. If another process stores one first, this is merged with it
    else if (this._pending === 0) await this._storeFeatures(this._known);
  }

  // ── read-only mode ───────────────────────────────────────────────────────

  /**
   * Connects if need be, and reads Redis. It never fails: the next one is along soon, and until then the features
   * there are stay as they are.
   */
  private _readOnlyRefresh(): Promise<void> {
    this._reading ??= this._readIfChanged()
      .catch((e) => {
        if (!this._closed) {
          fhLog.error(
            "RedisSessionStore: could not read the features, and will try again",
            withoutSecrets(e),
          );
        }
      })
      .finally(() => {
        this._reading = undefined;
      });
    return this._reading;
  }

  private async _readIfChanged(): Promise<void> {
    if (this._closed) return;
    await this._connect();
    if (this._closed) {
      await this._disconnect();
      return;
    }
    this._attached = true;
    this._active = true;

    let sha = await this._client.get(this._shaKey());
    if (sha === null || sha === this._lastSha) return;

    let raw: string | null | undefined;
    if (this._isCluster) {
      // the keys are in different slots, so cannot be read together. The features are written first, so these are the
      // sha's or newer, and newer ones have a new sha for the next refresh to find
      raw = await this._client.get(this._featuresKey());
    } else {
      [sha = null, raw] = await this._client.mGet([this._shaKey(), this._featuresKey()]);
    }

    const features = this._parseFeatures(raw);
    if (this._closed || sha === null) return;
    if (!features) {
      fhLog.warn(
        "RedisSessionStore: the features in redis are missing or unreadable, ignoring them",
      );
      return;
    }
    this._repository?.notify(SSEResultState.Features, features, REDIS_STORE_SOURCE);
    this._lastFeatures = features;
    this._lastSha = sha;
  }

  // ── async handlers for RawUpdateFeatureListener callbacks ───────────────

  private async _handleProcessUpdates(
    features: FeatureState[],
    received: FeatureState[] = [],
  ): Promise<void> {
    // the features the set leaves out are judged against those stored, which may not have been read yet
    if (!this._lastFeatures && !this._foundEmpty) {
      this._lastFeatures = (await this._readFeaturesFromRedis()) ?? undefined;
      this._foundEmpty = !this._lastFeatures;
    }
    await this._storeFeatures(
      features,
      new Set(this._missingFrom(features).map((f) => f.id)),
      received,
    );
    this._firstWriteDone = true;
  }

  /**
   * A full set with the newer version of a feature where this process has one, as the repository keeps that too
   * (feature-store.yaml redis_store.on_update.full_set_with_older). One with another key has been renamed.
   */
  private _withNewer(features: FeatureState[], held: Iterable<FeatureState>): FeatureState[] {
    const byId = new Map([...held].map((f) => [f.id, f]));
    return features.map((f) => {
      const there = byId.get(f.id);
      return there?.key === f.key && (there.version ?? -1) > (f.version ?? -1) ? there : f;
    });
  }

  /**
   * The features this process last saw in Redis that a full set leaves out, so FeatureHub no longer has them. One
   * another process has added since is not among them, so it is kept.
   */
  private _missingFrom(features: FeatureState[]): FeatureState[] {
    const ids = new Set(features.map((f) => f.id));
    return (this._lastFeatures ?? []).filter((f) => !ids.has(f.id));
  }

  /**
   * A stored copy at the version FeatureHub sent this process may be from before the feature was renamed, or its type
   * changed, as neither has a new version (feature-store.yaml redis_store.refresh_keeps_renames).
   */
  private _asSent(features: FeatureState[]): FeatureState[] {
    return features.map((f) => {
      const sent = this._sent.get(f.id);
      return sent !== undefined && sent.version === f.version ? sent : f;
    });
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
    await this._attachLate();
    const stored = await this._readFeaturesFromRedis();
    const removed = (stored ?? this._lastFeatures ?? this._seen ?? []).filter((f) =>
      this._isSame(f, feature),
    );
    // if Redis has lost them all, the rest are written. In a cluster an attempt can have removed it and failed before
    // the sha, which is then put right
    if (removed.length > 0 || stored === null || this._isCluster) {
      await this._storeFeatures([], new Set(removed.map((f) => f.id)));
    }
  }

  // ── public API ────────────────────────────────────────────────────────────

  /**
   * Connect to Redis, rehydrate the repository from any stored state, and start the
   * refresh timer. Must be awaited before the store is operational. Calling it again does nothing more, unless it
   * failed. With a read-only config it does not fail if Redis cannot be reached: the refresh timer keeps trying.
   */
  init(): Promise<void> {
    this._init ??= this._attach().catch((e) => {
      this._init = undefined;
      throw e;
    });
    return this._init;
  }

  /** init() for a constructor, which has no caller to tell: without the store, features still come from FeatureHub */
  private _initInBackground(): void {
    this.init().catch((e) => {
      fhLog.error(
        "RedisSessionStore: could not initialise, carrying on without the store",
        withoutSecrets(e),
      );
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

    if (this._refusesSeveralKeys()) return;

    if (this._readOnly) {
      if (this._closed) return;
      this._repository = this._config.repository() as InternalFeatureRepository;
      this._repository.onlySource = REDIS_STORE_SOURCE;
      // only for the full sets of other stores: see processUpdates
      this._listener = this._repository.registerRawUpdateFeatureListener(this);
      this._timer = setInterval(() => void this._readOnlyRefresh(), this._refreshIntervalMs);
      await this._readOnlyRefresh();
      return;
    }

    // before connecting, or FeatureHub's full set could come and go unseen. Still registered if connecting fails,
    // for when init() is called again
    if (this._listener === undefined && !this._closed) {
      this._repository = this._config.repository() as InternalFeatureRepository;
      this._listener = this._repository.registerRawUpdateFeatureListener(this);
    }

    await this._connect();

    // they may be given to the config after it is constructed
    if (!this._closed && this._refusesSeveralKeys()) this.close();

    if (this._closed) {
      // while it was connecting, when there was nothing to disconnect
      await this._disconnect();
      return;
    }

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
      this._refreshIntervalMs,
    );

    this._active = true;
  }

  private _refusesSeveralKeys(): boolean {
    if (this._config.getApiKeys().length <= 1) return false;

    fhLog.error(
      "RedisSessionStore: refusing to initialise — the config has several API keys, and the keys in Redis are for one " +
        "environment: other processes using it would be given the others' features, and could remove them.",
    );
    return true;
  }

  private async _connect(): Promise<void> {
    if (!this._client.isOpen) {
      fhLog.trace("connecting to redis");
      try {
        await this._client.connect();
      } catch (e) {
        // it is left open, and could not be connected again
        if (this._client.isOpen) this._client.destroy();
        throw withoutSecrets(e);
      }
      fhLog.trace("connected to redis");
    }

    if (this._listening || this._closed) return;
    this._listening = true;

    // Without a listener, losing the connection ends the process; with one the client reconnects. It is added once
    // connected, so that init() fails if Redis cannot be reached rather than waiting for it
    this._client.on("error", (e) => {
      fhLog.error("RedisSessionStore: redis connection error", withoutSecrets(e));
      if (this._closed) this._abandon();
    });
    this._client.on("ready", () => {
      if (this._closed) return;
      if (this._readOnly) void this._readOnlyRefresh();
      else void this._enqueue("refresh", () => this._refreshFromRedis());
    });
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

  private _destroy(): void {
    try {
      if (this._client.isOpen) this._client.destroy();
    } catch (e) {
      fhLog.error("RedisSessionStore: could not disconnect", withoutSecrets(e));
    }
  }

  get connected(): boolean {
    return this._active && (this._client.isReady ?? this._client.isOpen);
  }

  /**
   * Stop following the repository, and disconnect from Redis once the updates already received are written, or at once
   * if the connection is down (within 5 seconds for a cluster). A closed store cannot be used again.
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
    // a cluster client does not say whether its connections are down
    const limit = this._isCluster
      ? setTimeout(() => this._destroy(), CLUSTER_CLOSE_LIMIT_MS)
      : undefined;
    this._queue = this._queue
      .then(() => this._disconnect())
      .catch((e) => {
        fhLog.error("RedisSessionStore: could not disconnect cleanly", withoutSecrets(e));
        this._destroy();
      })
      .finally(() => clearTimeout(limit));
  }

  configChanged(): void {
    // no-op — environmentId is derived from the config key which doesn't change
  }

  // ── RawUpdateFeatureListener ─────────────────────────────────────────────

  processUpdates(features: FeatureState[], source: string): void {
    if (this._readOnly) {
      // Another store's full set has removed this one's features, which would not be
      // loaded again until they changed. This store's win, whichever was created first
      const another = STORE_SOURCES.has(source) && source !== REDIS_STORE_SOURCE;
      if (another && this._lastFeatures && !this._closed) {
        this._repository?.notify(SSEResultState.Features, this._lastFeatures, REDIS_STORE_SOURCE);
      }
      return;
    }
    if (!this._follows(source)) return;
    // before the first full set, what has come one at a time
    const before = this._known ?? [...this._sent.values()];
    const set = this._withNewer(features, before);
    const received = before.filter((f) => !set.some((k) => this._isSame(k, f)));
    this._known = set;
    const sent = this._withNewer(features, this._sent.values());
    this._sent.clear();
    sent.forEach((f) => this._sent.set(f.id, f));
    // any newer than FeatureHub's are in the set to write
    this._unwritten = [];
    this._unremoved = this._unremoved.filter((u) => !features.some((f) => this._isSame(f, u)));
    void this._write(
      "processUpdates",
      set,
      () => this._handleProcessUpdates(set, received),
      // FeatureHub may have sent a newer version than Redis was last seen to have
      () => [...this._missingFrom(set), ...received],
    );
  }

  processUpdate(feature: FeatureState, source: string): void {
    if (!this._follows(source)) return;
    if ((this._sent.get(feature.id)?.version ?? -1) <= (feature.version ?? -1)) {
      this._sent.set(feature.id, feature);
    }
    // at the same version too, as a lock, strategy or key can change without a new one
    if (this._known) {
      this._known = this._asSent(this._mergeFeatures([feature], this._known, new Set()));
    }
    this._unremoved = this._unremoved.filter((u) => !this._isSame(feature, u));
    void this._write("processUpdate", [feature], async () => {
      await this._attachLate();
      await this._storeFeatures([feature]);
    });
  }

  deleteFeature(feature: FeatureState, source: string): void {
    if (!this._follows(source)) return;
    const seen = [this._known, this._lastFeatures, this._seen]
      .flatMap((features) => features ?? [])
      .filter((f) => this._isSame(f, feature));
    this._sent.forEach((f, id) => {
      if (this._isSame(f, feature)) this._sent.delete(id);
    });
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
    return !this._readOnly && !STORE_SOURCES.has(source) && !this._closed;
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
    super(config, options, () => createClient({ url }) as unknown as RedisLike);
  }
}

/** Connect using a `RedisClientOptions` object (TLS, password, socket, etc.). */
export class RedisSessionStoreClient extends RedisSessionStoreBase {
  constructor(
    clientOptions: RedisClientOptions,
    config: FeatureHubConfig,
    options?: Partial<RedisSessionStoreOptions>,
  ) {
    super(config, options, () => createClient(clientOptions) as unknown as RedisLike);
  }
}

/** Connect to a Redis Cluster. WATCH/MULTI are skipped; writes are non-atomic: a GET, then sequential SETs. */
export class RedisSessionStoreCluster extends RedisSessionStoreBase {
  constructor(
    clusterOptions: RedisClusterOptions,
    config: FeatureHubConfig,
    options?: Partial<RedisSessionStoreOptions>,
  ) {
    super(config, options, () => createCluster(clusterOptions) as unknown as RedisLike, true);
  }
}
