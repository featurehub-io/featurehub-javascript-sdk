import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
  ClientFeatureRepository,
  type FeatureHubConfig,
  type FeatureState,
  FeatureValueType,
  InvalidConfigurationError,
  SSEResultState,
} from "featurehub-javascript-core-sdk";
import { WatchError } from "redis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RedisSessionStoreCluster, RedisSessionStoreUrl } from "../redis_session_store";

// ── helpers ──────────────────────────────────────────────────────────────────

/** Drain all pending microtasks and I/O callbacks so fire-and-forget async chains complete. */
async function flushAsync(): Promise<void> {
  // several turns, as a refresh waits for one itself; not the global, which may be faked
  for (let i = 0; i < 5; i++) await nextTurn();
}

function computeSha(features: FeatureState[]): string {
  const input = features
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((f) => `${f.id}:${f.version ?? 0}`)
    .join("|");
  return createHash("sha256").update(input).digest("hex");
}

function feat(overrides: Partial<FeatureState> = {}): FeatureState {
  return {
    id: "f1",
    key: "flag",
    version: 1,
    type: FeatureValueType.Boolean,
    value: true,
    ...overrides,
  } as FeatureState;
}

// ── fake Redis client ─────────────────────────────────────────────────────────

interface FakeMulti {
  set(key: string, value: string): FakeMulti;
  exec(): Promise<Array<unknown> | null>;
}

class FakeRedis extends EventEmitter {
  store: Map<string, string> = new Map();
  isOpen = false;
  /** The connection has dropped, and the client is trying to reconnect. */
  down = false;
  /** Fail this many reads, as the client does those in flight when the connection drops. */
  readFailTimes = 0;
  /** Throw WatchError from exec() this many times before succeeding. */
  watchFailTimes = 0;

  async connect(): Promise<void> {
    this.isOpen = true;
  }

  get isReady(): boolean {
    return this.isOpen && !this.down;
  }

  async close(): Promise<void> {
    this.isOpen = false;
  }

  destroy(): void {
    this.isOpen = false;
  }

  async get(key: string): Promise<string | null> {
    if (this.readFailTimes > 0) {
      this.readFailTimes--;
      throw new Error("read ECONNRESET");
    }
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async watch(_key: string): Promise<void> {}

  async unwatch(): Promise<void> {}

  multi(): FakeMulti {
    const store = this.store;
    const fail = () => {
      if (this.watchFailTimes > 0) {
        this.watchFailTimes--;
        throw new WatchError();
      }
    };
    const ops: Array<{ key: string; value: string }> = [];
    const m: FakeMulti = {
      set(key: string, value: string): FakeMulti {
        ops.push({ key, value });
        return m;
      },
      async exec(): Promise<Array<unknown> | null> {
        fail();
        for (const op of ops) {
          store.set(op.key, op.value);
        }
        return ops.map(() => "OK");
      },
    };
    return m;
  }
}

// ── config / store factories ──────────────────────────────────────────────────

const ENV_ID = "env-abc";

function makeConfig(
  repo: ClientFeatureRepository,
  opts: { clientEval?: boolean; apiKeys?: string[] } = {},
): FeatureHubConfig {
  return {
    environmentId: ENV_ID,
    clientEvaluated: () => opts.clientEval ?? true,
    getApiKeys: () => opts.apiKeys ?? ["key*"],
    repository: () => repo,
    registerRawUpdateFeatureListener: (listener: unknown) =>
      repo.registerRawUpdateFeatureListener(listener as never),
  } as unknown as FeatureHubConfig;
}

function makeStore(
  fakeRedis: FakeRedis,
  repo: ClientFeatureRepository,
  configOpts: { clientEval?: boolean; apiKeys?: string[] } = {},
  storeOpts: Partial<{
    prefix: string;
    backoffTimeout: number;
    retryUpdateCount: number;
    delayInit: boolean;
  }> = {},
) {
  const config = makeConfig(repo, configOpts);
  if (storeOpts.delayInit === undefined) {
    // reverse of normal
    storeOpts.delayInit = true;
  }
  const store = new RedisSessionStoreUrl("redis://unused", config, {
    refreshTimeout: 9999, // disable timer in most tests
    backoffTimeout: 0,
    ...storeOpts,
  });
  (store as unknown as { _client: FakeRedis })._client = fakeRedis;
  return { store, config };
}

function seedRedis(r: FakeRedis, features: FeatureState[]) {
  r.store.set(`featurehub_${ENV_ID}_sha`, computeSha(features));
  r.store.set(`featurehub_${ENV_ID}`, JSON.stringify(features));
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe("RedisSessionStore", () => {
  let repo: ClientFeatureRepository;
  let redis: FakeRedis;

  beforeEach(() => {
    repo = new ClientFeatureRepository();
    redis = new FakeRedis();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── init ────────────────────────────────────────────────────────────────────

  describe("init", () => {
    it("connects to redis if not already open", async () => {
      const { store } = makeStore(redis, repo);
      const spy = vi.spyOn(redis, "connect");
      await store.init();
      expect(spy).toHaveBeenCalledOnce();
      store.close();
    });

    it("skips connect when client is already open", async () => {
      redis.isOpen = true;
      const { store } = makeStore(redis, repo);
      const spy = vi.spyOn(redis, "connect");
      await store.init();
      expect(spy).not.toHaveBeenCalled();
      store.close();
    });

    it("registers itself as a RawUpdateFeatureListener", async () => {
      const { store } = makeStore(redis, repo);
      const spy = vi.spyOn(repo, "registerRawUpdateFeatureListener");
      await store.init();
      expect(spy).toHaveBeenCalledOnce();
      store.close();
    });

    it("does not notify repo when Redis is empty", async () => {
      const spy = vi.spyOn(repo, "notify");
      const { store } = makeStore(redis, repo);
      await store.init();
      expect(spy).not.toHaveBeenCalled();
      store.close();
    });

    it("replays stored features into repo on startup", async () => {
      const features = [feat({ id: "f1" }), feat({ id: "f2", key: "other" })];
      seedRedis(redis, features);

      const spy = vi.spyOn(repo, "notify");
      const { store } = makeStore(redis, repo);
      await store.init();

      expect(spy).toHaveBeenCalledOnce();
      expect(spy).toHaveBeenCalledWith(SSEResultState.Features, features, "redis-store");
      store.close();
    });

    it("refuses to init with server-evaluated API keys", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { store } = makeStore(redis, repo, {
        clientEval: false,
        apiKeys: ["server-key"],
      });
      const regSpy = vi.spyOn(repo, "registerRawUpdateFeatureListener");
      await store.init();
      expect(regSpy).not.toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it("refuses to init without an API key, which names the keys", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { store } = makeStore(redis, repo, { apiKeys: [] });
      const regSpy = vi.spyOn(repo, "registerRawUpdateFeatureListener");
      await store.init();
      expect(regSpy).not.toHaveBeenCalled();
      expect(redis.isOpen).toBe(false);
      errSpy.mockRestore();
    });

    it("only attaches once, however often it is called", async () => {
      const { store } = makeStore(redis, repo);
      const regSpy = vi.spyOn(repo, "registerRawUpdateFeatureListener");
      await Promise.all([store.init(), store.init()]);
      await store.init();
      expect(regSpy).toHaveBeenCalledOnce();
      store.close();
    });

    it("connected is true after init", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      expect(store.connected).toBe(true);
      store.close();
    });

    it("connected is false before init", () => {
      const { store } = makeStore(redis, repo);
      expect(store.connected).toBe(false);
    });
  });

  // ── processUpdates ──────────────────────────────────────────────────────────

  describe("processUpdates", () => {
    it("ignores updates from redis-store source", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      store.processUpdates([feat()], "redis-store");
      await flushAsync();
      expect(redis.store.size).toBe(0);
      store.close();
    });

    it("writes features and sha to Redis", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      const features = [feat({ id: "f1" })];

      store.processUpdates(features, "polling");
      await flushAsync();

      expect(redis.store.get(`featurehub_${ENV_ID}`)).toBe(JSON.stringify(features));
      expect(redis.store.get(`featurehub_${ENV_ID}_sha`)).toBe(computeSha(features));
      store.close();
    });

    it("skips write when computed sha matches Redis sha", async () => {
      const features = [feat({ id: "f1" })];
      seedRedis(redis, features);

      const { store } = makeStore(redis, repo);
      await store.init();

      const setSpy = vi.spyOn(redis, "set");
      store.processUpdates(features, "polling");
      await flushAsync();
      expect(setSpy).not.toHaveBeenCalled();
      store.close();
    });

    it("skips write when all incoming features are older than Redis", async () => {
      const newerFeatures = [feat({ id: "f1", version: 5 })];
      seedRedis(redis, newerFeatures);

      const { store } = makeStore(redis, repo);
      await store.init();

      const setSpy = vi.spyOn(redis, "set");
      store.processUpdates([feat({ id: "f1", version: 1 })], "polling");
      await flushAsync();
      expect(setSpy).not.toHaveBeenCalled();
      store.close();
    });

    it("merges when an external writer has changed Redis between init and processUpdates", async () => {
      // Start with f1v1 only in Redis
      const initialFeatures = [feat({ id: "f1", version: 1 })];
      seedRedis(redis, initialFeatures);

      const { store } = makeStore(redis, repo);
      await store.init(); // _lastSha = sha([f1v1])

      // Simulate another process writing [f1v1, f2v5] to Redis
      const externalFeatures = [
        feat({ id: "f1", version: 1 }),
        feat({ id: "f2", key: "b", version: 5 }),
      ];
      seedRedis(redis, externalFeatures); // _lastSha still sha([f1v1]) but redis sha is different

      // Incoming from FeatureHub: f1 is newer, f2 is older than what the external writer stored
      store.processUpdates(
        [feat({ id: "f1", version: 3 }), feat({ id: "f2", key: "b", version: 2 })],
        "polling",
      );
      await flushAsync();

      const stored = JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[];
      const f1 = stored.find((f) => f.id === "f1");
      const f2 = stored.find((f) => f.id === "f2");
      expect(f1?.version).toBe(3); // incoming newer
      expect(f2?.version).toBe(5); // external writer's version is newer
      store.close();
    });

    it("writes incoming directly when we are the sole writer (currentSha === _lastSha)", async () => {
      // Seed Redis, init (so _lastSha = sha(seed)), then processUpdates
      const seedFeatures = [feat({ id: "f1", version: 1 })];
      seedRedis(redis, seedFeatures);

      const { store } = makeStore(redis, repo);
      await store.init(); // _lastSha = sha([f1v1])

      // No external writer — redis sha still matches _lastSha
      store.processUpdates([feat({ id: "f1", version: 2 })], "polling");
      await flushAsync();

      const stored = JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[];
      expect(stored[0]?.version).toBe(2);
      store.close();
    });
  });

  // ── processUpdate ───────────────────────────────────────────────────────────

  describe("processUpdate", () => {
    it("ignores updates from redis-store source", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      store.processUpdate(feat(), "redis-store");
      await flushAsync();
      expect(redis.store.size).toBe(0);
      store.close();
    });

    it("never writes a lone feature to an empty Redis, only a full set", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      const [ling, orm] = [feat({ id: "ling", key: "ling" }), feat({ id: "orm", key: "orm" })];
      store.processUpdate(ling, "streaming");
      await flushAsync();
      expect(redis.store.size).toBe(0);

      store.processUpdates([ling], "streaming");
      await flushAsync();
      redis.store.clear();
      store.processUpdate(orm, "streaming");
      await flushAsync();

      expect(JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)).toEqual([ling, orm]);
      store.close();
    });

    it("replaces an existing feature with a newer version", async () => {
      const existing = [feat({ id: "f1", version: 1, value: false })];
      seedRedis(redis, existing);

      const { store } = makeStore(redis, repo);
      await store.init();
      store.processUpdate(feat({ id: "f1", version: 2, value: true }), "streaming");
      await flushAsync();

      const stored = JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[];
      expect(stored[0]?.version).toBe(2);
      expect(stored[0]?.value).toBe(true);
      store.close();
    });

    it("skips write when Redis already has same or newer version", async () => {
      const existing = [feat({ id: "f1", version: 5 })];
      seedRedis(redis, existing);

      const { store } = makeStore(redis, repo);
      await store.init();

      const setSpy = vi.spyOn(redis, "set");
      store.processUpdate(feat({ id: "f1", version: 3 }), "streaming");
      await flushAsync();
      expect(setSpy).not.toHaveBeenCalled();
      store.close();
    });

    it("adds alongside existing features without replacing them", async () => {
      const existing = [feat({ id: "f1", version: 1 })];
      seedRedis(redis, existing);

      const { store } = makeStore(redis, repo);
      await store.init();
      store.processUpdate(feat({ id: "f2", key: "other", version: 1 }), "streaming");
      await flushAsync();

      const stored = JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[];
      expect(stored).toHaveLength(2);
      store.close();
    });
  });

  // ── deleteFeature ───────────────────────────────────────────────────────────

  describe("deleteFeature", () => {
    it("ignores deletes from redis-store source", async () => {
      const existing = [feat({ id: "f1" })];
      seedRedis(redis, existing);

      const { store } = makeStore(redis, repo);
      await store.init();

      const setSpy = vi.spyOn(redis, "set");
      store.deleteFeature(feat({ id: "f1" }), "redis-store");
      await flushAsync();
      expect(setSpy).not.toHaveBeenCalled();
      store.close();
    });

    it("removes a feature from Redis", async () => {
      const existing = [feat({ id: "f1" }), feat({ id: "f2", key: "b" })];
      seedRedis(redis, existing);

      const { store } = makeStore(redis, repo);
      await store.init();
      store.deleteFeature(feat({ id: "f1" }), "streaming");
      await flushAsync();

      const stored = JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[];
      expect(stored).toHaveLength(1);
      expect(stored[0]?.id).toBe("f2");
      store.close();
    });

    it("is a no-op when feature is not in Redis", async () => {
      const existing = [feat({ id: "f2", key: "b" })];
      seedRedis(redis, existing);

      const { store } = makeStore(redis, repo);
      await store.init();

      const setSpy = vi.spyOn(redis, "set");
      store.deleteFeature(feat({ id: "unknown" }), "streaming");
      await flushAsync();
      expect(setSpy).not.toHaveBeenCalled();
      store.close();
    });

    it("is a no-op when Redis has no features at all", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();

      const setSpy = vi.spyOn(redis, "set");
      store.deleteFeature(feat({ id: "f1" }), "streaming");
      await flushAsync();
      expect(setSpy).not.toHaveBeenCalled();
      store.close();
    });
  });

  // ── WATCH retry ─────────────────────────────────────────────────────────────

  describe("WATCH/MULTI/EXEC retry", () => {
    it("retries after WatchError and succeeds", async () => {
      vi.useFakeTimers();
      redis.watchFailTimes = 2;
      const { store } = makeStore(redis, repo, {}, { backoffTimeout: 1, retryUpdateCount: 5 });
      await store.init();

      store.processUpdates([feat({ id: "f1" })], "polling");
      // Advance enough for each retry sleep and drain microtasks between
      await vi.advanceTimersByTimeAsync(10);

      expect(redis.store.get(`featurehub_${ENV_ID}_sha`)).toBe(computeSha([feat({ id: "f1" })]));
      store.close();
    });

    it("gives up after exhausting retryUpdateCount", async () => {
      vi.useFakeTimers();
      redis.watchFailTimes = 99;
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const { store } = makeStore(redis, repo, {}, { backoffTimeout: 1, retryUpdateCount: 3 });
      await store.init();

      store.processUpdates([feat()], "polling");
      await vi.advanceTimersByTimeAsync(50);

      expect(redis.store.has(`featurehub_${ENV_ID}_sha`)).toBe(false);
      expect(errSpy.mock.calls.some((c) => String(c[1]).includes("exhausted"))).toBe(true);
      errSpy.mockRestore();
      store.close();
    });
  });

  // ── refresh timer ───────────────────────────────────────────────────────────

  describe("refresh timer", () => {
    it("notifies repo when Redis sha changes on tick", async () => {
      vi.useFakeTimers();
      const config = makeConfig(repo);
      const s = new RedisSessionStoreUrl("redis://unused", config, {
        refreshTimeout: 1,
        backoffTimeout: 0,
        delayInit: true,
      });
      (s as unknown as { _client: FakeRedis })._client = redis;
      await s.init();

      const newFeatures = [feat({ id: "f1", version: 9 })];
      seedRedis(redis, newFeatures);

      const notifySpy = vi.spyOn(repo, "notify");
      await vi.advanceTimersByTimeAsync(1100);
      await flushAsync();

      expect(notifySpy).toHaveBeenCalledWith(SSEResultState.Features, newFeatures, "redis-store");
      s.close();
    });

    it("does not notify repo when sha is unchanged on tick", async () => {
      vi.useFakeTimers();
      const features = [feat({ id: "f1" })];
      seedRedis(redis, features);

      const config = makeConfig(repo);
      const s = new RedisSessionStoreUrl("redis://unused", config, {
        refreshTimeout: 1,
        backoffTimeout: 0,
        delayInit: true,
      });
      (s as unknown as { _client: FakeRedis })._client = redis;
      await s.init();

      const notifySpy = vi.spyOn(repo, "notify");
      await vi.advanceTimersByTimeAsync(1100);
      await flushAsync();

      expect(notifySpy).not.toHaveBeenCalled();
      s.close();
    });
  });

  // ── close ────────────────────────────────────────────────────────────────────

  describe("close", () => {
    it("sets connected to false", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      store.close();
      expect(store.connected).toBe(false);
    });

    it("disconnects from Redis once what it was given is written", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      store.processUpdates([feat()], "polling");
      store.close();
      store.close();
      await flushAsync();
      expect(redis.store.has(`featurehub_${ENV_ID}`)).toBe(true);
      expect(redis.isOpen).toBe(false);
    });

    it("stops following the repository", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      store.close();
      repo.notify(SSEResultState.Features, [feat()], "polling");
      await flushAsync();
      expect(redis.store.size).toBe(0);
    });

    it("disconnects if it is closed while connecting", async () => {
      const { store } = makeStore(redis, repo);
      const init = store.init();
      store.close();
      await init;
      expect(redis.isOpen).toBe(false);
      // it followed the repository while connecting, and no longer does
      repo.notify(SSEResultState.Features, [feat()], "streaming-service");
      await flushAsync();
      expect(redis.store.size).toBe(0);
    });
  });

  describe("FeatureHub answering before Redis is connected", () => {
    const ling = feat({ id: "ling", key: "ling" });
    const orm = feat({ id: "orm", key: "orm" });
    const stored = () => JSON.parse(redis.store.get(`featurehub_${ENV_ID}`) ?? "null");
    let connected: () => void;

    beforeEach(() => {
      const connecting = new Promise<void>((resolve) => (connected = resolve));
      vi.spyOn(redis, "connect").mockImplementation(async () => {
        await connecting;
        redis.isOpen = true;
      });
    });

    it("writes a feature as FeatureHub last sent it, though its version is the same", async () => {
      const { store } = makeStore(redis, repo);
      const init = store.init();
      const locked = { ...ling, l: true };
      const renamed = { ...orm, key: "ormkorn", version: 0 };
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      repo.notify(SSEResultState.Feature, locked, "streaming-service");
      repo.notify(SSEResultState.Feature, renamed, "streaming-service"); // an older version
      await flushAsync();
      connected();
      await init;
      expect(stored()).toEqual([locked, orm]);
      store.close();
    });

    it("writes the full set once connected, with the updates and deletions since", async () => {
      const { store } = makeStore(redis, repo);
      const init = store.init();
      const ormV2 = feat({ id: "orm", key: "orm", version: 2 });
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();
      repo.notify(SSEResultState.Feature, ormV2, "streaming-service");
      repo.notify(SSEResultState.DeleteFeature, ling, "streaming-service");
      await flushAsync();
      expect(redis.store.size).toBe(0);

      connected();
      await init;

      expect(stored()).toEqual([ormV2]);
      store.close();
    });

    it("keeps FeatureHub's set rather than replacing it with the older one in Redis", async () => {
      const tofu = feat({ id: "tofu", key: "tofu" });
      seedRedis(redis, [ling, tofu]);
      const { store } = makeStore(redis, repo);
      const init = store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();

      connected();
      await init;

      expect(repo.feature("orm").exists).toBe(true);
      expect(repo.feature("tofu").exists).toBe(false);
      expect(stored()).toEqual([ling, orm]);
      store.close();
    });

    it("still has the full set when a later init() connects", async () => {
      vi.spyOn(redis, "connect").mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
      const { store } = makeStore(redis, repo);
      await expect(store.init()).rejects.toThrow("ECONNREFUSED");
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();

      connected();
      await store.init();

      expect(stored()).toEqual([ling, orm]);
      store.close();
    });

    // feature-store.yaml conformance own-store-is-a-store
    it.each([
      ["local-yaml-store", false],
      ["chago-store", false],
      ["chago", true],
    ])("writes what comes from %s: %s", async (source, writes) => {
      const { store } = makeStore(redis, repo);
      const init = store.init();
      repo.notify(SSEResultState.Features, [ling], source);
      connected();
      await init;
      repo.notify(SSEResultState.Features, [ling, orm], source);
      await flushAsync();

      if (writes) expect(stored()).toEqual([ling, orm]);
      else expect(redis.store.size).toBe(0);
      store.close();
    });
  });

  it("writes the features again if Redis has lost them but not their sha", async () => {
    const ling = feat({ id: "ling", key: "ling" });
    seedRedis(redis, [ling]);
    const { store } = makeStore(redis, repo);
    await store.init();
    redis.store.delete(`featurehub_${ENV_ID}`);

    store.processUpdates([ling], "polling");
    await flushAsync();

    expect(JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)).toEqual([ling]);
    store.close();
  });

  describe("features another process has written", () => {
    const ling = feat({ id: "ling", key: "ling" });
    const orm = feat({ id: "orm", key: "orm" });
    const lingV2 = { ...ling, version: 2 };
    const ormV2 = { ...orm, version: 2 };
    const fiona = feat({ id: "fiona", key: "fiona" });
    const refresh = async () => {
      redis.emit("ready");
      await flushAsync();
      await flushAsync();
    };

    it("gives the repository, at the next refresh, one merged into its own write", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();
      seedRedis(redis, [ling, ormV2]);
      repo.notify(SSEResultState.Feature, lingV2, "streaming-service");
      await flushAsync();

      await refresh();
      expect(repo.feature("orm").version).toBe(2);
      expect(repo.feature("ling").version).toBe(2);

      // and only once
      const notify = vi.spyOn(repo, "notify");
      await refresh();
      expect(notify).not.toHaveBeenCalled();
      store.close();
    });

    it("gives the repository one that was stored before FeatureHub answered with an older set", async () => {
      seedRedis(redis, [ling, ormV2]);
      const { store } = makeStore(redis, repo);
      const init = store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await init;

      await refresh();
      expect(repo.feature("orm").version).toBe(2);
      store.close();
    });

    it("does not undo a rename that has no new version, in the repository or Redis", async () => {
      // the first process stored it before the rename
      const omu = feat({ id: "omu", key: "omu" });
      const renamed = { ...omu, key: "omu_co" };
      seedRedis(redis, [omu, ling]);
      const { store } = makeStore(redis, repo);
      await store.init();
      repo.notify(SSEResultState.Features, [renamed, ling], "polling-service");
      await flushAsync();

      seedRedis(redis, [omu, { ...ling, version: 2 }]);
      await refresh();
      expect(repo.feature("ling").version).toBe(2);
      expect(repo.serverProvidedFeatureKeys.sort()).toEqual(["ling", "omu_co"]);

      // Redis loses them, so the next update writes what this process knows
      redis.store.clear();
      repo.notify(SSEResultState.Feature, { ...ling, version: 3 }, "polling-service");
      await flushAsync();
      expect(
        JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)
          .map((f: FeatureState) => f.key)
          .sort(),
      ).toEqual(["ling", "omu_co"]);
      store.close();
    });

    it("removes one that a full set leaves out, if a refresh saw it while the set was waiting", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();
      seedRedis(redis, [ling, orm, feat({ id: "tofu", key: "tofu" })]);

      redis.emit("ready");
      store.processUpdates([lingV2, orm], "streaming-service");
      await flushAsync();

      expect(JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)).toEqual([lingV2, orm]);
      store.close();
    });

    it("does not take from the repository a feature that could not be written", async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 1 });
      await store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();
      redis.watchFailTimes = 1;
      repo.notify(SSEResultState.Feature, fiona, "streaming-service");
      await flushAsync();
      seedRedis(redis, [ling, ormV2]);

      await refresh();
      expect(repo.feature("orm").version).toBe(2);
      expect(repo.feature("fiona").exists).toBe(true);
      store.close();
    });

    it("does not bring back one that could not be written, but later was, and has since been deleted", async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 1 });
      await store.init();
      repo.notify(SSEResultState.Features, [ling], "streaming-service");
      await flushAsync();
      redis.watchFailTimes = 1;
      repo.notify(SSEResultState.Feature, orm, "streaming-service");
      await flushAsync();
      repo.notify(SSEResultState.Feature, ormV2, "streaming-service");
      await flushAsync();
      seedRedis(redis, [ling]);

      await refresh();
      expect(repo.feature("orm").exists).toBe(false);
      store.close();
    });

    it("gives the repository the stored set and an update that came before it was loaded", async () => {
      seedRedis(redis, [ling, orm]);
      const { store } = makeStore(redis, repo);
      const init = store.init();
      const notify = vi.spyOn(repo, "notify");
      store.processUpdate(fiona, "streaming-service"); // before it is attached
      while (redis.isOpen === false) await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      repo.notify(SSEResultState.Feature, fiona, "streaming-service");
      await init;
      await flushAsync();

      const loads = notify.mock.calls.filter(([, , source]) => source === "redis-store");
      expect(loads.map(([, data]) => (data as FeatureState[]).map((f) => f.id))).toEqual([
        ["ling", "orm", "fiona"],
      ]);
      store.close();
    });

    it("writes the rest if a deletion finds that Redis has lost them", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();
      redis.store.clear();
      repo.notify(SSEResultState.DeleteFeature, orm, "streaming-service");
      await flushAsync();

      expect(JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)).toEqual([ling]);
      store.close();
    });

    it("does not load a feature whose deletion came before the stored set was loaded", async () => {
      seedRedis(redis, [ling, orm]);
      const { store } = makeStore(redis, repo);
      const init = store.init();
      while (redis.isOpen === false) await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      repo.notify(SSEResultState.DeleteFeature, orm, "streaming-service");
      await init;
      await flushAsync();

      expect(repo.feature("ling").exists).toBe(true);
      expect(repo.feature("orm").exists).toBe(false);
      store.close();
    });

    it("writes the rest if a deletion follows a full set that was never written", async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 1 });
      await store.init();
      redis.watchFailTimes = 1;
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();
      expect(redis.store.size).toBe(0);
      repo.notify(SSEResultState.DeleteFeature, orm, "streaming-service");
      await flushAsync();

      expect(JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)).toEqual([ling]);
      store.close();
    });

    describe("a full set after an update that could not be written", () => {
      const start = async (update: FeatureState) => {
        const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 1 });
        await store.init();
        repo.notify(SSEResultState.Features, [ling], "streaming-service");
        await flushAsync();
        redis.watchFailTimes = 1;
        repo.notify(SSEResultState.Feature, update, "streaming-service");
        await flushAsync();
        expect(redis.watchFailTimes).toBe(0); // it was given up
        return store;
      };
      const stored = () => JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[];
      const ling5 = { ...ling, version: 5 };

      it("removes the feature if another process has stored it, and the set leaves it out", async () => {
        const store = await start(orm);
        seedRedis(redis, [ling, orm]);
        repo.notify(SSEResultState.Features, [ling], "streaming-service");
        await flushAsync();
        expect(stored()).toEqual([ling]);

        await refresh();
        expect(repo.feature("orm").exists).toBe(false);
        store.close();
      });

      it("keeps a newer copy, and a feature this process never had", async () => {
        const store = await start(orm);
        seedRedis(redis, [ling, ormV2, fiona]);
        repo.notify(SSEResultState.Features, [ling], "streaming-service");
        await flushAsync();
        expect(stored()).toEqual([ling, ormV2, fiona]);
        store.close();
      });

      it("writes the newer version that the repository keeps", async () => {
        const store = await start(ling5);
        repo.notify(SSEResultState.Features, [ling], "streaming-service");
        await flushAsync();
        expect(repo.feature("ling").version).toBe(5);
        expect(stored()).toEqual([ling5]);
        store.close();
      });

      it("writes the newer version if Redis has been emptied", async () => {
        const store = await start(ling5);
        redis.store.clear();
        repo.notify(SSEResultState.Features, [ling], "streaming-service");
        await flushAsync();
        expect(stored()).toEqual([ling5]);
        store.close();
      });

      it("uses the set's copy of a feature that has been renamed", async () => {
        const store = await start(ling5);
        redis.store.clear();
        const renamed = { ...ling, key: "lingling-kwong", version: 2 };
        repo.notify(SSEResultState.Features, [renamed], "streaming-service");
        await flushAsync();
        expect(repo.feature("lingling-kwong").version).toBe(2);
        expect(stored()).toEqual([renamed]);
        store.close();
      });
    });

    // Redis is empty, and a lone feature is never written as every feature
    describe("single features received before the first full set", () => {
      const ling5 = { ...ling, version: 5 };
      const stored = () => JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[];

      it.each([
        ["once connected", true],
        ["while connecting", false],
      ])("writes the newer version that the repository keeps: %s", async (_when, connected) => {
        const { store } = makeStore(redis, repo);
        const init = store.init();
        if (connected) await init;
        repo.notify(SSEResultState.Feature, ling5, "streaming-service");
        if (connected) await flushAsync();
        repo.notify(SSEResultState.Features, [ling], "streaming-service");
        await init;
        await flushAsync();
        expect(repo.feature("ling").version).toBe(5);
        expect(stored()).toEqual([ling5]);
        store.close();
      });

      it("removes one that the set leaves out, if another process has stored it", async () => {
        const { store } = makeStore(redis, repo);
        await store.init();
        repo.notify(SSEResultState.Feature, orm, "streaming-service");
        await flushAsync();
        seedRedis(redis, [ling, orm]);
        repo.notify(SSEResultState.Features, [ling], "streaming-service");
        await flushAsync();
        expect(stored()).toEqual([ling]);
        await refresh();
        expect(repo.feature("orm").exists).toBe(false);
        store.close();
      });
    });

    describe("a removal that could not be written", () => {
      const start = async () => {
        const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 1 });
        await store.init();
        repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
        await flushAsync();
        redis.watchFailTimes = 1;
        return store;
      };
      const stored = () => JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[];

      it.each([
        ["a deletion", SSEResultState.DeleteFeature, orm],
        ["a full set", SSEResultState.Features, [ling]],
      ])(
        "does not come back at a refresh, and is written with the next update: %s",
        async (_, state, data) => {
          const store = await start();
          repo.notify(state, data, "streaming-service");
          await flushAsync();
          seedRedis(redis, [lingV2, orm]);

          await refresh();
          expect(repo.feature("orm").exists).toBe(false);
          expect(repo.feature("ling").version).toBe(2);
          expect(stored()).toEqual([lingV2, orm]); // a refresh only reads

          repo.notify(SSEResultState.Feature, fiona, "streaming-service");
          await flushAsync();
          expect(stored()).toEqual([lingV2, fiona]);
          store.close();
        },
      );

      it("keeps the feature if another process has since stored a newer version", async () => {
        const store = await start();
        repo.notify(SSEResultState.DeleteFeature, orm, "streaming-service");
        await flushAsync();
        seedRedis(redis, [ling, ormV2]);

        await refresh();
        expect(repo.feature("orm").version).toBe(2);
        store.close();
      });

      it("does not come back at a version that could not be written either", async () => {
        const store = await start();
        redis.watchFailTimes = 2;
        repo.notify(SSEResultState.Feature, { ...orm, version: 3 }, "streaming-service");
        await flushAsync();
        repo.notify(SSEResultState.Features, [ling], "streaming-service");
        await flushAsync();
        seedRedis(redis, [ling, { ...orm, version: 3 }]);

        await refresh();
        expect(repo.feature("orm").exists).toBe(false);
        store.close();
      });

      it("does not come back if it had never been seen in Redis", async () => {
        const store = await start();
        const tofu = feat({ id: "tofu", key: "tofu" });
        redis.watchFailTimes = 2;
        repo.notify(SSEResultState.Feature, tofu, "streaming-service");
        await flushAsync();
        repo.notify(SSEResultState.Features, [lingV2, orm], "streaming-service");
        await flushAsync();
        expect(redis.watchFailTimes).toBe(0); // both were given up
        seedRedis(redis, [lingV2, orm, tofu]);

        await refresh();
        expect(repo.feature("tofu").exists).toBe(false);
        store.close();
      });

      it.each([
        ["a deletion", SSEResultState.DeleteFeature, orm],
        ["a full set", SSEResultState.Features, [ling]],
      ])(
        "does not come back at a newer version the write itself found: %s",
        async (_, state, data) => {
          const store = await start();
          seedRedis(redis, [ling, ormV2]);
          repo.notify(state, data, "streaming-service");
          await flushAsync();
          seedRedis(redis, [lingV2, ormV2]);

          await refresh();
          expect(repo.feature("ling").version).toBe(2);
          expect(repo.feature("orm").exists).toBe(false);
          store.close();
        },
      );

      it("keeps the feature if FeatureHub sends it again while the deletion is waiting", async () => {
        const store = await start();
        repo.notify(SSEResultState.DeleteFeature, orm, "streaming-service");
        repo.notify(SSEResultState.Feature, orm, "streaming-service");
        await flushAsync();
        seedRedis(redis, [lingV2, orm]);

        await refresh();
        expect(repo.feature("orm").exists).toBe(true);
        store.close();
      });

      it("keeps the feature if FeatureHub sends it again", async () => {
        const store = await start();
        repo.notify(SSEResultState.DeleteFeature, orm, "streaming-service");
        await flushAsync();
        repo.notify(SSEResultState.Feature, orm, "streaming-service");
        await flushAsync();

        expect(repo.feature("orm").exists).toBe(true);
        expect(stored()).toEqual([ling, orm]);
        store.close();
      });
    });

    it("does not take from the repository a feature the store is about to be told of", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();

      // whenever the update arrives while the refresh is reading
      for (let turns = 0; turns < 12; turns++) {
        const added = feat({ id: `fiona${turns}`, key: `fiona${turns}` });
        const held = JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[];
        seedRedis(
          redis,
          held.map((f) => (f.id === "orm" ? { ...f, version: turns + 10 } : f)),
        );
        redis.emit("ready");
        for (let i = 0; i < turns; i++) await Promise.resolve();
        repo.notify(SSEResultState.Feature, added, "streaming-service");
        const notify = vi.spyOn(repo, "notify");
        await flushAsync();
        const lost = notify.mock.calls.some(
          ([, data]) => !(data as FeatureState[]).some((f) => f.id === added.id),
        );
        expect(lost, `after ${turns} turns`).toBe(false);
        notify.mockRestore();
        await flushAsync();
      }
      store.close();
    });

    it("does not take from the repository a feature that is still to be written", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();
      seedRedis(redis, [ling, ormV2]);
      const notify = vi.spyOn(repo, "notify");

      redis.emit("ready");
      store.processUpdate(fiona, "streaming-service");
      await flushAsync();
      expect(notify).not.toHaveBeenCalled();

      await refresh();
      expect(repo.feature("orm").version).toBe(2);
      expect(repo.feature("fiona").exists).toBe(true);
      store.close();
    });
  });

  describe("losing the connection", () => {
    const ling = feat({ id: "ling", key: "ling" });
    const orm = feat({ id: "orm", key: "orm" });
    let errSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => errSpy.mockRestore());

    it("logs the error, and is not connected until the client reconnects", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();

      redis.down = true;
      // an EventEmitter throws an error nothing listens for, which ends the process
      expect(() => redis.emit("error", new Error("Socket closed unexpectedly"))).not.toThrow();
      expect(errSpy).toHaveBeenCalled();
      expect(store.connected).toBe(false);

      redis.down = false;
      redis.emit("ready");
      expect(store.connected).toBe(true);
      store.close();
    });

    it("only reads on reconnecting, leaving FeatureHub's next update to write what Redis has lost", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      store.processUpdates([ling, orm], "polling");
      await flushAsync();

      redis.store.clear();
      redis.emit("ready");
      await flushAsync();

      expect(redis.store.size).toBe(0);

      store.processUpdates([ling, orm], "polling");
      await flushAsync();
      expect(JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)).toEqual([ling, orm]);
      expect(redis.store.get(`featurehub_${ENV_ID}_sha`)).toBe(computeSha([ling, orm]));
      store.close();
    });

    it("logs, rather than ending the process, when the constructor cannot connect", async () => {
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        // nothing listens on port 1
        const store = new RedisSessionStoreUrl("redis://127.0.0.1:1", makeConfig(repo));
        await vi.waitFor(() => expect(errSpy).toHaveBeenCalled());
        await flushAsync();

        expect(unhandled).not.toHaveBeenCalled();
        expect(store.connected).toBe(false);
        store.close();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });

    it("keeps the other features when an update or deletion is the first to find Redis empty", async () => {
      seedRedis(redis, [ling, orm]);
      const { store } = makeStore(redis, repo);
      await store.init();

      // sent while the connection was down, so they come before the refresh
      redis.store.clear();
      store.processUpdate(feat({ id: "fiona", key: "fiona" }), "streaming");
      redis.emit("ready");
      await flushAsync();
      const ids = () =>
        (JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[]).map((f) => f.id);
      expect(ids()).toEqual(["ling", "orm", "fiona"]);

      redis.store.clear();
      store.deleteFeature(ling, "streaming");
      redis.emit("ready");
      await flushAsync();
      expect(ids()).toEqual(["orm", "fiona"]);
      store.close();
    });

    it("writes nothing on reconnecting if it has had no features", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      redis.emit("ready");
      await flushAsync();
      expect(redis.store.size).toBe(0);
      store.close();
    });

    it("loads what another process wrote meanwhile", async () => {
      seedRedis(redis, [ling]);
      const { store } = makeStore(redis, repo);
      await store.init();
      const notifySpy = vi.spyOn(repo, "notify");

      seedRedis(redis, [ling, orm]);
      redis.emit("ready");
      await flushAsync();

      expect(notifySpy).toHaveBeenCalledWith(SSEResultState.Features, [ling, orm], "redis-store");
      store.close();
    });

    it("retries an update or a deletion that was interrupted", async () => {
      vi.useFakeTimers();
      seedRedis(redis, [ling]);
      const { store } = makeStore(redis, repo);
      await store.init();

      redis.readFailTimes = 1;
      store.processUpdate(orm, "streaming");
      await vi.advanceTimersByTimeAsync(10);
      expect(JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)).toEqual([ling, orm]);

      redis.readFailTimes = 1;
      store.deleteFeature(ling, "streaming");
      await vi.advanceTimersByTimeAsync(10);
      expect(JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)).toEqual([orm]);
      store.close();
    });

    it("does not wait to reconnect when it is closed", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      const closeSpy = vi.spyOn(redis, "close");
      redis.down = true;
      store.close();
      expect(redis.isOpen).toBe(false);
      await flushAsync();
      expect(closeSpy).not.toHaveBeenCalled();
    });

    it("can be initialised again after failing to connect", async () => {
      const { store } = makeStore(redis, repo);
      vi.spyOn(redis, "connect").mockImplementationOnce(async () => {
        // the client is left open when the first connection fails
        redis.isOpen = true;
        throw new Error("connect ECONNREFUSED");
      });
      await expect(store.init()).rejects.toThrow("ECONNREFUSED");
      expect(redis.isOpen).toBe(false);

      await store.init();
      expect(store.connected).toBe(true);
      store.close();
    });
  });

  // feature-store.yaml redis_store.on_update and write: removals reach Redis
  describe("removals", () => {
    const ling = feat({ id: "ling", key: "ling" });
    const orm = feat({ id: "orm", key: "orm" });
    const fiona = feat({ id: "fiona", key: "fiona" });

    const storedIds = () =>
      (JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!) as FeatureState[])
        .map((f) => f.id)
        .sort();

    it("removes features a full set leaves out, though nothing in it is newer", async () => {
      seedRedis(redis, [ling, orm]);
      const { store } = makeStore(redis, repo);
      await store.init();

      store.processUpdates([ling], "polling");
      await flushAsync();

      expect(storedIds()).toEqual(["ling"]);
      expect(redis.store.get(`featurehub_${ENV_ID}_sha`)).toBe(computeSha([ling]));
      store.close();
    });

    it("keeps a feature another process has added since", async () => {
      seedRedis(redis, [ling, orm]);
      const { store } = makeStore(redis, repo);
      await store.init();
      seedRedis(redis, [ling, orm, fiona]);

      store.processUpdates([ling], "polling");
      await flushAsync();

      expect(storedIds()).toEqual(["fiona", "ling"]);
      store.close();
    });

    it("deletes a feature even if another process wrote first", async () => {
      seedRedis(redis, [ling, orm]);
      const { store } = makeStore(redis, repo);
      await store.init();
      seedRedis(redis, [ling, orm, fiona]);

      store.deleteFeature(orm, "streaming");
      await flushAsync();

      expect(storedIds()).toEqual(["fiona", "ling"]);
      store.close();
    });

    it("keeps a feature made again with the same key", async () => {
      const again = feat({ id: "orm-again", key: "orm" });
      seedRedis(redis, [ling, again]);
      const { store } = makeStore(redis, repo);
      await store.init();

      store.deleteFeature(orm, "streaming");
      await flushAsync();
      expect(storedIds()).toEqual(["ling", "orm-again"]);

      // with no id there is only the key to go by
      store.deleteFeature({ key: "orm" } as FeatureState, "streaming");
      await flushAsync();
      expect(storedIds()).toEqual(["ling"]);
      store.close();
    });

    it("applies updates in order, one at a time", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();

      store.processUpdates([ling], "streaming");
      store.processUpdate(orm, "streaming");
      store.processUpdate(fiona, "streaming");
      store.deleteFeature(ling, "streaming");
      await flushAsync();

      expect(storedIds()).toEqual(["fiona", "orm"]);
      store.close();
    });
  });

  // featurehub-protocol.yaml encoding.sha: ordered by code unit, not by locale
  it.each(["[{}]", "[null]", "{}"])(
    "keeps its features when Redis holds %s, and loads them once repaired with the same sha",
    async (damaged) => {
      const ling = feat({ id: "ling", key: "ling" });
      seedRedis(redis, [ling]);
      const { store } = makeStore(redis, repo);
      await store.init();

      const newer = [{ ...ling, version: 2, value: false }];
      seedRedis(redis, newer);
      redis.store.set(`featurehub_${ENV_ID}`, damaged);
      redis.emit("ready");
      await flushAsync();
      expect(repo.getFlag("ling")).toBe(true);

      seedRedis(redis, newer);
      redis.emit("ready");
      await flushAsync();
      expect(repo.getFlag("ling")).toBe(false);
      store.close();
    },
  );

  // its writes are not atomic, and its client has no isReady
  describe("with a cluster", () => {
    class FakeCluster extends FakeRedis {
      hung = false;
      private readonly waiting: Array<(e: Error) => void> = [];

      override get isReady(): boolean {
        return undefined as unknown as boolean;
      }

      override get(key: string): Promise<string | null> {
        if (this.hung) return new Promise((_, reject) => this.waiting.push(reject));
        return super.get(key);
      }

      override destroy(): void {
        super.destroy();
        this.waiting.splice(0).forEach((fail) => fail(new Error("disconnected")));
      }
    }

    async function start() {
      const cluster = new FakeCluster();
      const ling = feat({ id: "ling", key: "ling" });
      const orm = feat({ id: "orm", key: "orm" });
      seedRedis(cluster, [ling, orm]);
      const store = new RedisSessionStoreCluster({ rootNodes: [] }, makeConfig(repo), {
        delayInit: true,
        backoffTimeout: 0,
      });
      (store as unknown as { _client: FakeRedis })._client = cluster;
      await store.init();
      return { cluster, store, ling, orm };
    }

    it("puts the sha right when a deletion failed before writing it", async () => {
      vi.useFakeTimers();
      const { cluster, store, ling, orm } = await start();
      const set = cluster.set.bind(cluster);
      let failures = 1;
      vi.spyOn(cluster, "set").mockImplementation(async (key, value) => {
        if (key.endsWith("_sha") && failures-- > 0) throw new Error("read ECONNRESET");
        return set(key, value);
      });

      store.deleteFeature(orm, "streaming");
      await vi.advanceTimersByTimeAsync(10);
      expect(JSON.parse(cluster.store.get(`featurehub_${ENV_ID}`)!)).toEqual([ling]);
      expect(cluster.store.get(`featurehub_${ENV_ID}_sha`)).toBe(computeSha([ling]));
      store.close();
      vi.useRealTimers();
    });

    it("disconnects when it is closed while the connection is down", async () => {
      vi.useFakeTimers();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const { cluster, store, orm } = await start();
      cluster.hung = true;
      store.processUpdate({ ...orm, version: 2 }, "streaming");
      await vi.advanceTimersByTimeAsync(10);
      store.close();
      await vi.advanceTimersByTimeAsync(5000);
      expect(cluster.isOpen).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      error.mockRestore();
      vi.useRealTimers();
    });

    it("writes what it was given, then disconnects, when it is closed", async () => {
      vi.useFakeTimers();
      const { cluster, store, ling, orm } = await start();
      const newer = { ...orm, version: 2 };
      store.processUpdate(newer, "streaming");
      store.close();
      await vi.advanceTimersByTimeAsync(10);
      expect(cluster.isOpen).toBe(false);
      expect(cluster.store.get(`featurehub_${ENV_ID}_sha`)).toBe(computeSha([ling, newer]));
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    });
  });

  // feature-store.yaml redis_store.write: known_features = to_write
  // feature-store.yaml redis_store.refresh_keeps_renames
  it("keeps FeatureHub's lock, strategies and value at a refresh when the version is the same", async () => {
    const omu = feat({ id: "omu", key: "omu", value: false, l: true, strategies: [] });
    const chago = feat({ id: "chago", key: "chago" });
    const strategies = [{ id: "s1", percentage: 0, value: true, attributes: [] }];
    seedRedis(redis, [{ ...omu, l: false, value: true, strategies } as FeatureState, chago]);
    const { store } = makeStore(redis, repo);
    await store.init();
    repo.notify(SSEResultState.Features, [omu, chago], "streaming-service");
    await flushAsync();

    // another process, with the older copy of omu, stores a newer chago
    seedRedis(redis, [
      { ...omu, l: false, value: true, strategies } as FeatureState,
      { ...chago, version: 2 },
    ]);
    redis.emit("ready");
    await flushAsync();
    expect(repo.feature("chago").version).toBe(2);
    expect(repo.feature("omu").locked).toBe(true);
    expect(repo.feature("omu").flag).toBe(false);
    store.close();
  });

  describe("what is written once Redis has lost everything", () => {
    const ling = feat({ id: "ling", key: "ling" });
    const orm = feat({ id: "orm", key: "orm" });
    const fiona = feat({ id: "fiona", key: "fiona" });
    const stored = () => JSON.parse(redis.store.get(`featurehub_${ENV_ID}`) ?? "[]");

    it("does not have a feature another process had deleted before this one's last write", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();
      seedRedis(redis, [orm]); // another process hears of the deletion first
      repo.notify(SSEResultState.Feature, { ...orm, version: 2 }, "streaming-service");
      await flushAsync();
      expect(stored()).toEqual([{ ...orm, version: 2 }]);

      redis.store.clear();
      repo.notify(SSEResultState.Feature, { ...orm, version: 3 }, "streaming-service");
      await flushAsync();
      expect(stored()).toEqual([{ ...orm, version: 3 }]);
      store.close();
    });

    it("has one that another process had added, and the names FeatureHub last sent", async () => {
      const { store } = makeStore(redis, repo);
      await store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await flushAsync();
      seedRedis(redis, [ling, orm, fiona]);
      const renamed = { ...ling, key: "lingling" };
      repo.notify(SSEResultState.Feature, renamed, "streaming-service");
      await flushAsync();

      redis.store.clear();
      repo.notify(SSEResultState.Feature, { ...orm, version: 2 }, "streaming-service");
      await flushAsync();
      expect(stored()).toEqual([renamed, { ...orm, version: 2 }, fiona]);
      // the repository has not been given fiona yet
      redis.emit("ready");
      await flushAsync();
      await flushAsync();
      expect(repo.feature("fiona").exists).toBe(true);
      store.close();
    });
  });

  // feature-store.yaml redis_store.attach.on_error.never_filled
  describe("a full set given up while Redis is still empty", () => {
    const ling = feat({ id: "ling", key: "ling" });
    const orm = feat({ id: "orm", key: "orm" });
    const tofu = feat({ id: "tofu", key: "tofu" });
    const stored = () => JSON.parse(redis.store.get(`featurehub_${ENV_ID}`) ?? "[]");
    beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
    afterEach(() => vi.restoreAllMocks());

    const refresh = async () => {
      redis.emit("ready");
      await flushAsync();
      await flushAsync();
    };
    const giveUpFirstSet = async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 2 });
      await store.init();
      redis.watchFailTimes = 2;
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await vi.waitFor(() => expect(redis.watchFailTimes).toBe(0));
      await flushAsync();
      expect(redis.store.size).toBe(0);
      return store;
    };

    it("is written by a refresh, as it is by then, and only until that succeeds", async () => {
      const store = await giveUpFirstSet();
      redis.watchFailTimes = 4;
      repo.notify(SSEResultState.Feature, { ...ling, version: 2 }, "streaming-service");
      repo.notify(SSEResultState.DeleteFeature, orm, "streaming-service");
      await vi.waitFor(() => expect(redis.watchFailTimes).toBe(0));
      await flushAsync();
      redis.watchFailTimes = 2; // the first refresh's is given up as well
      redis.emit("ready");
      await vi.waitFor(() => expect(redis.watchFailTimes).toBe(0));
      await flushAsync();
      expect(redis.store.size).toBe(0);

      await refresh();
      expect(stored()).toEqual([{ ...ling, version: 2 }]);

      redis.store.clear();
      await refresh();
      expect(redis.store.size).toBe(0);
      store.close();
    });

    it("is not written over what another process has stored since", async () => {
      const store = await giveUpFirstSet();
      const newer = { ...ling, version: 3 };
      seedRedis(redis, [newer, tofu]);
      await refresh();
      expect(stored()).toEqual([newer, tofu]);
      // orm could not be written, so the repository keeps it
      expect(repo.feature("ling").version).toBe(3);
      expect(repo.feature("orm").exists).toBe(true);
      expect(repo.feature("tofu").exists).toBe(true);

      redis.store.clear();
      await refresh();
      expect(redis.store.size).toBe(0);
      store.close();
    });

    it("keeps what another process has stored since, if it came while the store was connecting", async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 2 });
      redis.watchFailTimes = 2;
      const init = store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await init;
      expect(redis.watchFailTimes).toBe(0); // it was given up
      expect(redis.store.size).toBe(0);

      seedRedis(redis, [ling, orm, tofu]);
      await refresh();
      expect(stored()).toEqual([ling, orm, tofu]);
      expect(repo.feature("tofu").exists).toBe(true);
      store.close();
    });

    it("keeps what another process stores between the attempts to write it", async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 2 });
      await store.init();
      vi.spyOn(redis, "watch").mockImplementationOnce(async () => {
        seedRedis(redis, [tofu]);
      });
      redis.watchFailTimes = 1;
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await vi.waitFor(() => expect(stored()).toHaveLength(3));
      expect(stored()).toEqual([tofu, ling, orm]);
      store.close();
    });

    it("is retried if it came while the store was connecting, though the store was filled and emptied since", async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 1 });
      vi.spyOn(redis, "watch").mockImplementationOnce(async () => {
        seedRedis(redis, [tofu]);
      });
      redis.watchFailTimes = 1;
      const init = store.init();
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await init;
      expect(redis.watchFailTimes).toBe(0); // it was given up
      expect(stored()).toEqual([tofu]);
      redis.store.clear();
      await refresh();
      expect(stored()).toEqual(expect.arrayContaining([ling, orm]));
      store.close();
    });

    it("does not bring back an older version than a write that failed has seen there", async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 2 });
      await store.init();
      const newer = { ...ling, version: 2 };
      seedRedis(redis, [newer]);
      redis.watchFailTimes = 2;
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await vi.waitFor(() => expect(redis.watchFailTimes).toBe(0));
      await flushAsync();
      expect(stored()).toEqual([newer]); // it was given up

      redis.store.clear();
      repo.notify(SSEResultState.Feature, tofu, "streaming-service");
      await vi.waitFor(() => expect(redis.store.size).toBe(2));
      expect(stored()).toEqual([newer, orm, tofu]);
      store.close();
    });

    it("does not bring back a feature deleted since, which only a write that failed has seen", async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 2 });
      await store.init();
      seedRedis(redis, [tofu]);
      redis.watchFailTimes = 2;
      repo.notify(SSEResultState.Features, [ling], "streaming-service");
      await vi.waitFor(() => expect(redis.watchFailTimes).toBe(0));
      await flushAsync();

      redis.store.clear();
      redis.watchFailTimes = 2;
      const deleted = { key: "tofu" } as FeatureState;
      repo.notify(SSEResultState.DeleteFeature, deleted, "streaming-service");
      await vi.waitFor(() => expect(redis.watchFailTimes).toBe(0));
      await flushAsync();
      repo.notify(SSEResultState.Feature, orm, "streaming-service");
      await vi.waitFor(() => expect(redis.store.size).toBe(2));
      expect(stored()).toEqual([ling, orm]);
      store.close();
    });

    it("is not written once a write that failed has seen features there, which may have been deleted", async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 1 });
      await store.init();
      // another process stores its features between this one's first look and its write, which then fails
      vi.spyOn(redis, "watch").mockImplementationOnce(async () => {
        seedRedis(redis, [{ ...ling, version: 0 }, orm]);
      });
      redis.watchFailTimes = 1;
      repo.notify(SSEResultState.Features, [ling, orm], "streaming-service");
      await vi.waitFor(() => expect(redis.watchFailTimes).toBe(0));
      await flushAsync();
      redis.store.clear();
      await refresh();
      expect(redis.store.size).toBe(0);
      store.close();
    });
  });

  // feature-store.yaml redis_store.attach.on_error
  describe("a first read that only succeeds later", () => {
    const ling = feat({ id: "ling", key: "ling" });
    const orm = feat({ id: "orm", key: "orm" });
    const stored = () =>
      JSON.parse(redis.store.get(`featurehub_${ENV_ID}`) ?? "[]").map((f: FeatureState) => f.key);
    beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
    afterEach(() => vi.restoreAllMocks());

    const startWithoutRedis = async () => {
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 2 });
      redis.readFailTimes = 1000;
      const initialised = store.init();
      repo.notify(SSEResultState.Features, [ling], "streaming-service");
      await initialised;
      await flushAsync();
      redis.readFailTimes = 0;
      return store;
    };

    it("writes what FeatureHub sent to an empty Redis, without waiting for its next update", async () => {
      const store = await startWithoutRedis();
      expect(redis.store.size).toBe(0);
      redis.emit("ready");
      await flushAsync();
      expect(stored()).toEqual(["ling"]);
      store.close();
    });

    it.each([
      ["a refresh", () => redis.emit("ready")],
      [
        "an update",
        () => repo.notify(SSEResultState.Feature, { ...ling, version: 2 }, "streaming-service"),
      ],
      ["a full set", () => repo.notify(SSEResultState.Features, [ling], "streaming-service")],
      ["a deletion", () => repo.notify(SSEResultState.DeleteFeature, feat({ id: "x" }), "sse")],
    ])("removes what FeatureHub no longer has when it is %s", async (_name, act) => {
      seedRedis(redis, [ling, orm]);
      const store = await startWithoutRedis();
      act();
      await flushAsync();
      await flushAsync();
      expect(stored()).toEqual(["ling"]);
      expect(repo.feature("orm").exists).toBe(false);
      store.close();
    });

    it.each([
      ["what FeatureHub sent while Redis could not be read", startWithoutRedis],
      [
        "what FeatureHub sent while the store connected",
        async () => {
          const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 2 });
          redis.watchFailTimes = 2;
          const initialised = store.init();
          repo.notify(SSEResultState.Features, [ling], "streaming-service");
          await initialised;
          return store;
        },
      ],
    ])("tries the write of %s again at each refresh, until it succeeds", async (_name, start) => {
      seedRedis(redis, [{ ...ling, version: 0 }, orm]);
      const store = await start();
      for (let refresh = 0; refresh < 2; refresh++) {
        redis.watchFailTimes = 2;
        redis.emit("ready");
        await vi.waitFor(() => expect(redis.watchFailTimes).toBe(0)); // it was given up
        await flushAsync();
        expect(stored()).toEqual(["ling", "orm"]);
        expect(repo.feature("orm").exists).toBe(false);
        expect(repo.feature("ling").version).toBe(1);
      }

      // another process adds one meanwhile, which is not FeatureHub's to have removed
      const tofu = feat({ id: "tofu", key: "tofu" });
      seedRedis(redis, [{ ...ling, version: 0 }, orm, tofu]);
      redis.emit("ready");
      await vi.waitFor(() => expect(stored()).toEqual(["ling", "tofu"]));
      await flushAsync();
      expect(repo.feature("orm").exists).toBe(false);
      expect(repo.feature("tofu").exists).toBe(true);

      // and only until then: a refresh only reads
      redis.store.clear();
      redis.emit("ready");
      await flushAsync();
      expect(redis.store.size).toBe(0);
      store.close();
    });

    it("loads what is stored, with a newer single feature, though the write is given up", async () => {
      seedRedis(redis, [{ ...ling, version: 0 }, orm]);
      const { store } = makeStore(redis, repo, {}, { retryUpdateCount: 2 });
      redis.watchFailTimes = 2;
      const initialised = store.init();
      repo.notify(SSEResultState.Feature, ling, "streaming-service");
      await initialised;
      redis.emit("ready");
      await vi.waitFor(() => expect(repo.feature("orm").exists).toBe(true));
      await flushAsync();
      expect(repo.feature("ling").version).toBe(1);
      expect(stored()).toEqual(["ling", "orm"]);
      store.close();
    });
  });

  it("sorts ids by code unit for the sha", async () => {
    const { store } = makeStore(redis, repo);
    await store.init();
    store.processUpdates([feat({ id: "a", key: "a" }), feat({ id: "B", key: "b" })], "polling");
    await flushAsync();
    expect(redis.store.get(`featurehub_${ENV_ID}_sha`)).toBe(
      createHash("sha256").update("B:1|a:1").digest("hex"),
    );
    store.close();
  });

  // ── custom prefix ────────────────────────────────────────────────────────────

  describe("custom prefix", () => {
    it("uses the configured prefix for all keys", async () => {
      const { store } = makeStore(redis, repo, {}, { prefix: "myapp" });
      await store.init();
      store.processUpdates([feat()], "polling");
      await flushAsync();

      expect(redis.store.has(`myapp_${ENV_ID}_sha`)).toBe(true);
      expect(redis.store.has(`myapp_${ENV_ID}`)).toBe(true);
      store.close();
    });
  });
});

describe("RedisSessionStore settings", () => {
  const start = (
    options: { retryUpdateCount?: number; refreshTimeout?: number } = {},
    apiKeys = ["key*"],
  ) => {
    const redis = new FakeRedis();
    const features = [feat()];
    redis.store.set(`featurehub_${ENV_ID}`, JSON.stringify(features));
    redis.store.set(`featurehub_${ENV_ID}_sha`, computeSha(features));
    const repo = new ClientFeatureRepository();
    const store = new RedisSessionStoreUrl("redis://unused", makeConfig(repo, { apiKeys }), {
      ...options,
      delayInit: true,
    });
    (store as unknown as { _client: FakeRedis })._client = redis;
    return { redis, repo, store, apiKeys };
  };

  it("loads, writes and disconnects with no retries", async () => {
    const { redis, repo, store } = start({ retryUpdateCount: 0 });
    await store.init();
    expect(repo.getFlag("flag")).toBe(true);

    repo.notify(SSEResultState.Features, [feat({ version: 2 })], "polling");
    await flushAsync();
    expect(JSON.parse(redis.store.get(`featurehub_${ENV_ID}`)!)[0].version).toBe(2);

    store.close();
    await flushAsync();
    expect(redis.isOpen).toBe(false);
  });

  it.each([0, -1, NaN])("refuses a refreshTimeout of %s", (refreshTimeout) => {
    expect(() => start({ refreshTimeout })).toThrow(InvalidConfigurationError);
  });

  it("does not refresh without pause when refreshTimeout is longer than a timer can be", async () => {
    const setTimer = vi.spyOn(globalThis, "setInterval");
    const { store } = start({ refreshTimeout: 1e9 });
    await store.init();
    expect(setTimer.mock.calls.at(-1)![1]).toBe(2 ** 31 - 1);
    setTimer.mockRestore();
    store.close();
  });

  it("refuses several API keys, given before or while it connects", async () => {
    const before = start({}, ["env-abc/ling*", "env-orm/orm*"]);
    await before.store.init();
    expect([before.redis.isOpen, before.repo.getFlag("flag")]).toEqual([false, undefined]);

    const during = start();
    const attached = during.store.init();
    during.apiKeys.push("env-orm/orm*");
    await attached;
    await flushAsync();
    expect([during.redis.isOpen, during.repo.getFlag("flag")]).toEqual([false, undefined]);
  });
});
