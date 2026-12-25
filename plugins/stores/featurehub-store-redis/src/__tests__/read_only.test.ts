import { EventEmitter } from "node:events";

import {
  EdgeFeatureHubConfig,
  type FeatureState,
  FeatureValueType,
  fhLog,
  InvalidConfigurationError,
  Readyness,
  SSEResultState,
} from "featurehub-javascript-core-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RedisSessionStoreCluster, RedisSessionStoreUrl } from "../redis_session_store";

const KEY = "featurehub_kwong";
const SHA = "featurehub_kwong_sha";

/** What a Redis user who can only read may do: anything else is recorded, and fails. */
class ReadOnlyRedis extends EventEmitter {
  readonly data = new Map<string, string>();
  isOpen = false;
  unreachable = false;
  failing = false;
  reads = 0;
  readonly forbidden: string[] = [];

  get isReady(): boolean {
    return this.isOpen;
  }

  async connect(): Promise<void> {
    if (this.isOpen) throw new Error("Socket already opened");
    this.isOpen = true;
    if (this.unreachable) throw new Error("ECONNREFUSED");
  }

  async close(): Promise<void> {
    this.isOpen = false;
  }

  destroy(): void {
    this.isOpen = false;
  }

  async get(key: string): Promise<string | null> {
    this.reads++;
    if (this.failing) throw new Error("ECONNRESET");
    return this.data.get(key) ?? null;
  }

  async mGet(keys: string[]): Promise<Array<string | null>> {
    return Promise.all(keys.map((k) => this.get(k)));
  }

  private refuse(command: string): never {
    this.forbidden.push(command);
    throw new Error(`NOPERM ${command}`);
  }

  set = () => this.refuse("set");
  watch = () => this.refuse("watch");
  unwatch = () => this.refuse("unwatch");
  multi = () => this.refuse("multi");

  hold(sha: string, features: FeatureState[]): void {
    this.data.set(SHA, sha);
    this.data.set(KEY, JSON.stringify(features));
  }
}

const feat = (key: string, version: number, value: string): FeatureState =>
  ({ id: key, key, version, type: FeatureValueType.String, value }) as FeatureState;

const closing: Array<() => void> = [];

function start(
  redis: ReadOnlyRedis,
  options: { refreshTimeout?: number } = {},
  Store: typeof RedisSessionStoreUrl | typeof RedisSessionStoreCluster = RedisSessionStoreUrl,
) {
  const config = EdgeFeatureHubConfig.readOnly("lingling/kwong/ling*orm");
  const store = new Store("redis://unused" as never, config, { ...options, delayInit: true });
  (store as unknown as { _client: ReadOnlyRedis })._client = redis;
  closing.push(() => config.forceClose());
  const notify = vi.spyOn(config.repository(), "notify");
  const values = () =>
    Object.fromEntries(
      [...config.repository().simpleFeatures()].filter(([, value]) => value !== undefined),
    );
  return { config, store, notify, values };
}

// feature-store.yaml read_only
describe("a store with a read-only config", () => {
  let redis: ReadOnlyRedis;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(fhLog, "error").mockImplementation(() => {});
    vi.spyOn(fhLog, "warn").mockImplementation(() => {});
    redis = new ReadOnlyRedis();
  });

  afterEach(() => {
    closing.splice(0).forEach((close) => close());
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ["a single node", RedisSessionStoreUrl],
    ["a cluster", RedisSessionStoreCluster],
  ])("loads and refreshes from %s, without writing", async (_what, Store) => {
    redis.hold("1", [feat("ling", 1, "mango"), feat("orm", 1, "tofu")]);
    const mGet = vi.spyOn(redis, "mGet");
    const { config, store, notify, values } = start(redis, { refreshTimeout: 1 }, Store);

    await store.init();
    expect(config.readiness).toBe(Readyness.Ready);
    expect(store.connected).toBe(true);
    expect(values()).toEqual({ ling: "mango", orm: "tofu" });

    await vi.advanceTimersByTimeAsync(3000);
    expect(notify).toHaveBeenCalledTimes(1);

    redis.hold("2", [feat("ling", 2, "durian"), feat("fiona", 1, "uni")]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(values()).toEqual({ ling: "durian", fiona: "uni" });

    expect(redis.forbidden).toEqual([]);
    // the keys are in different slots of a cluster
    expect(mGet).toHaveBeenCalledTimes(Store === RedisSessionStoreCluster ? 0 : 2);
  });

  it("refreshes every 5 seconds by default", async () => {
    const { store } = start(redis);
    await store.init();
    await vi.advanceTimersByTimeAsync(4999);
    expect(redis.reads).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(redis.reads).toBe(2);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("refuses a refresh of %d", (seconds) => {
    expect(() => start(redis, { refreshTimeout: seconds })).toThrow(InvalidConfigurationError);
  });

  it("does not write what the application gives the repository, even to an empty Redis", async () => {
    const { config, store } = start(redis);
    await store.init();
    const repository = config.repository();
    repository.notify(SSEResultState.Features, [feat("chago", 1, "char-siu")], "application");
    repository.notify(SSEResultState.Feature, feat("chago", 2, "juad"), "application");
    repository.notify(SSEResultState.DeleteFeature, feat("chago", 2, "juad"), "application");
    await vi.advanceTimersByTimeAsync(10000);
    expect(redis.forbidden).toEqual([]);
    expect(redis.data.size).toBe(0);
  });

  it("is ready with a stored empty set", async () => {
    redis.hold("none", []);
    const { config, store } = start(redis);
    await store.init();
    expect(config.readiness).toBe(Readyness.Ready);
  });

  it.each(["empty", "out of reach"])("becomes ready late, when Redis started %s", async (how) => {
    redis.unreachable = how === "out of reach";
    const { config, store } = start(redis);
    await store.init();

    const waiting = config.waitForReady(1000);
    await vi.advanceTimersByTimeAsync(1200);
    expect(await waiting).toBe(Readyness.NotReady);

    redis.unreachable = false;
    redis.hold("1", [feat("ling", 1, "mango")]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(config.readiness).toBe(Readyness.Ready);
  });

  it.each<[string, (redis: ReadOnlyRedis) => void]>([
    ["fails", (r) => (r.failing = true)],
    ["is emptied", (r) => r.data.clear()],
    ["loses the features but not the sha", (r) => r.data.set(SHA, "2") && r.data.delete(KEY)],
    ["holds broken JSON", (r) => r.data.set(SHA, "2").set(KEY, "[{")],
    ["holds null", (r) => r.data.set(SHA, "2").set(KEY, "null")],
    ["holds only an invalid feature", (r) => r.data.set(SHA, "2").set(KEY, "[{}]")],
    ["holds something else", (r) => r.data.set(SHA, "2").set(KEY, '["ling"]')],
  ])("keeps its features when Redis %s, and then follows it again", async (_what, damage) => {
    redis.hold("1", [feat("ling", 1, "mango")]);
    const { config, store, values } = start(redis);
    await store.init();

    damage(redis);
    await vi.advanceTimersByTimeAsync(5000);
    expect(config.readiness).toBe(Readyness.Ready);
    expect(values()).toEqual({ ling: "mango" });

    redis.failing = false;
    // the same sha as the unreadable features had
    redis.hold("2", [feat("ling", 2, "durian")]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(values()).toEqual({ ling: "durian" });
  });

  it("puts its features back after another store's full set, without reading or writing", async () => {
    redis.hold("1", [feat("ling", 1, "mango"), feat("orm", 1, "tofu")]);
    const { config, store, notify, values } = start(redis);
    await store.init();
    const { reads } = redis;

    config
      .repository()
      .notify(SSEResultState.Features, [feat("ling", 1, "stored")], "local-session-store");
    await vi.advanceTimersByTimeAsync(0);

    expect(values()).toEqual({ ling: "mango", orm: "tofu" });
    expect(notify).toHaveBeenCalledTimes(3);
    expect(redis.reads).toBe(reads);
    expect(redis.forbidden).toEqual([]);
  });

  // yaml.store.after_featurehub
  it("ignores a YAML file's features once it has loaded its own, and no listener is told", async () => {
    redis.hold("1", [feat("ling", 1, "mango")]);
    const { config, store, notify, values } = start(redis);
    config
      .repository()
      .notify(SSEResultState.Features, [feat("tofu", 1, "yaml")], "local-yaml-store");
    expect(values()).toEqual({ tofu: "yaml" }); // until then the file's are used

    await store.init();
    expect(values()).toEqual({ ling: "mango" });

    const processUpdates = vi.fn();
    config
      .repository()
      .registerRawUpdateFeatureListener({ processUpdates, close: () => {} } as never);
    const told = vi.fn();
    config.repository().feature("ling").addListener(told);
    notify.mockClear();
    config
      .repository()
      .notify(SSEResultState.Features, [feat("ling", 9, "yaml")], "local-yaml-store");
    expect(values()).toEqual({ ling: "mango" });
    await vi.advanceTimersByTimeAsync(0);
    expect(notify).toHaveBeenCalledOnce(); // nothing needed putting back
    expect(processUpdates).not.toHaveBeenCalled();
    expect(told).not.toHaveBeenCalled();
  });

  it("reads once at a time, however slow Redis is", async () => {
    const { store } = start(redis);
    await store.init();
    const get = vi.spyOn(redis, "get").mockReturnValue(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(20000);
    expect(get).toHaveBeenCalledOnce();
  });

  it("stops and disconnects when the config is closed", async () => {
    const { config, store } = start(redis);
    await store.init();
    const { reads } = redis;
    config.close();
    await vi.advanceTimersByTimeAsync(20000);
    expect(redis.reads).toBe(reads);
    expect(redis.isOpen).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("wins over another store with a higher version, and replaces a feature made again", async () => {
    redis.hold("1", [feat("ling", 2, "mango")]);
    const { config, store, values } = start(redis, { refreshTimeout: 1 });
    await store.init();
    config
      .repository()
      .notify(SSEResultState.Features, [feat("ling", 5, "tofu")], "local-session-store");
    await vi.advanceTimersByTimeAsync(0);
    expect(values()).toEqual({ ling: "mango" });

    redis.hold("2", [{ ...feat("ling", 1, "durian"), id: "made-again" }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(values()).toEqual({ ling: "durian" });
  });

  it("is not left with the config if its Redis URL is invalid", async () => {
    const config = EdgeFeatureHubConfig.readOnly("lingling/kwong/ling*orm");
    expect(() => new RedisSessionStoreUrl("localhost:6379", config)).toThrow();
    expect(() => config.init()).toThrow(InvalidConfigurationError);

    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    config.forceClose();
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
