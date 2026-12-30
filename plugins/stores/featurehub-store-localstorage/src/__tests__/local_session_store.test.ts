import {
  ClientFeatureRepository,
  type FeatureHubConfig,
  type FeatureState,
  FeatureValueType,
  Readyness,
  SSEResultState,
} from "featurehub-javascript-core-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { LocalSessionStore } from "../local_session_store";

// Minimal in-memory Storage implementation for testing
class FakeStorage implements Storage {
  private _data: Record<string, string> = {};

  get length(): number {
    return Object.keys(this._data).length;
  }

  key(index: number): string | null {
    return Object.keys(this._data)[index] ?? null;
  }

  getItem(key: string): string | null {
    return Object.prototype.hasOwnProperty.call(this._data, key) ? this._data[key]! : null;
  }

  setItem(key: string, value: string): void {
    this._data[key] = value;
  }

  removeItem(key: string): void {
    delete this._data[key];
  }

  clear(): void {
    this._data = {};
  }
}

const FEATURE_URL = "https://edge.featurehub.io/features?apiKey=abc123";

function makeConfig(repo: ClientFeatureRepository, featureUrl = FEATURE_URL): FeatureHubConfig {
  return {
    featureUrl: () => featureUrl,
    repository: () => repo,
  } as unknown as FeatureHubConfig;
}

function makeFeature(overrides: Partial<FeatureState> = {}): FeatureState {
  return {
    id: "f1",
    key: "banana",
    version: 1,
    type: FeatureValueType.Boolean,
    value: true,
    ...overrides,
  } as FeatureState;
}

describe("LocalSessionStore", () => {
  let repo: ClientFeatureRepository;
  let storage: FakeStorage;

  beforeEach(() => {
    repo = new ClientFeatureRepository();
    storage = new FakeStorage();
  });

  describe("initialisation", () => {
    it("registers itself as a RawUpdateFeatureListener on construction", () => {
      const registerSpy = vi.spyOn(repo, "registerRawUpdateFeatureListener");
      const config = makeConfig(repo);
      new LocalSessionStore(config, storage);
      expect(registerSpy).toHaveBeenCalledOnce();
    });

    it("does nothing when session storage is empty", () => {
      const notifySpy = vi.spyOn(repo, "notify");
      const config = makeConfig(repo);
      new LocalSessionStore(config, storage);
      expect(notifySpy).not.toHaveBeenCalled();
    });

    it("replays stored features into the repository on startup", () => {
      const feature = makeFeature();
      const stored: Record<string, FeatureState> = { [feature.id]: feature };
      storage.setItem(FEATURE_URL, JSON.stringify(stored));

      const notifySpy = vi.spyOn(repo, "notify");
      const config = makeConfig(repo);
      new LocalSessionStore(config, storage);

      expect(notifySpy).toHaveBeenCalledOnce();
      expect(notifySpy).toHaveBeenCalledWith(
        SSEResultState.Features,
        [feature],
        "local-session-store",
      );
    });

    it.each(['{"ling":{}}', '{"ling":null}', '"kwong"', "null"])(
      "ignores %s, which has no valid feature",
      (stored) => {
        storage.setItem(FEATURE_URL, stored);
        new LocalSessionStore(makeConfig(repo), storage);
        expect(repo.readyness).toBe(Readyness.NotReady);
      },
    );

    it("ignores malformed JSON in session storage", () => {
      storage.setItem(FEATURE_URL, "not-valid-json{{{");
      const notifySpy = vi.spyOn(repo, "notify");
      const config = makeConfig(repo);
      expect(() => new LocalSessionStore(config, storage)).not.toThrow();
      expect(notifySpy).not.toHaveBeenCalled();
    });
  });

  describe("processUpdates", () => {
    it("persists a full feature list to session storage", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      const f1 = makeFeature({ id: "f1", key: "banana" });
      const f2 = makeFeature({ id: "f2", key: "apple", value: false });

      store.processUpdates([f1, f2], "polling-service");

      const saved = JSON.parse(storage.getItem(FEATURE_URL)!) as Record<string, FeatureState>;
      expect(saved["f1"]).toMatchObject({ id: "f1", key: "banana" });
      expect(saved["f2"]).toMatchObject({ id: "f2", key: "apple" });
    });

    it("replaces the entire store on each call", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdates([makeFeature({ id: "f1", key: "banana" })], "polling-service");
      store.processUpdates([makeFeature({ id: "f2", key: "apple" })], "polling-service");

      const saved = JSON.parse(storage.getItem(FEATURE_URL)!) as Record<string, FeatureState>;
      expect(Object.keys(saved)).toEqual(["f2"]);
    });

    it("drops updates from local-session-store source", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdates([makeFeature()], "local-session-store");
      expect(storage.getItem(FEATURE_URL)).toBeNull();
    });
  });

  describe("processUpdate", () => {
    it("upserts a single feature in session storage", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdates([], "polling-service");
      const f1 = makeFeature({ id: "f1", key: "banana", value: true });
      const f2 = makeFeature({ id: "f2", key: "apple", value: false });

      store.processUpdate(f1, "streaming-service");
      store.processUpdate(f2, "streaming-service");

      const saved = JSON.parse(storage.getItem(FEATURE_URL)!) as Record<string, FeatureState>;
      expect(saved["f1"]).toMatchObject({ key: "banana" });
      expect(saved["f2"]).toMatchObject({ key: "apple" });
    });

    it("overwrites an existing feature with the same id", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdates([], "polling-service");
      store.processUpdate(makeFeature({ id: "f1", value: true }), "streaming-service");
      store.processUpdate(makeFeature({ id: "f1", value: false }), "streaming-service");

      const saved = JSON.parse(storage.getItem(FEATURE_URL)!) as Record<string, FeatureState>;
      expect(saved["f1"]!.value).toBe(false);
    });

    it("drops updates from local-session-store source", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdates([], "polling-service");
      store.processUpdate(makeFeature(), "local-session-store");
      expect(storage.getItem(FEATURE_URL)).toBe("{}");
    });
  });

  describe("delete", () => {
    it("is a no-op — does not remove the feature from session storage", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdates([], "polling-service");
      store.processUpdate(makeFeature({ id: "f1" }), "polling-service");

      const before = storage.getItem(FEATURE_URL);
      store.deleteFeature(makeFeature({ id: "f1" }), "polling-service");
      expect(storage.getItem(FEATURE_URL)).toBe(before);
    });

    it("is a no-op for a feature that does not exist", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdates([], "polling-service");
      expect(() =>
        store.deleteFeature(makeFeature({ id: "unknown" }), "polling-service"),
      ).not.toThrow();
    });
  });

  describe("configChanged", () => {
    it("does nothing when featureUrl has not changed", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdates([], "polling-service");
      store.processUpdate(makeFeature({ id: "f1" }), "polling-service");
      const before = storage.getItem(FEATURE_URL);

      store.configChanged();
      expect(storage.getItem(FEATURE_URL)).toBe(before);
    });

    it("switches to new key and replays stored data when featureUrl changes", () => {
      const newUrl = "https://edge.featurehub.io/features?apiKey=xyz";
      const feature = makeFeature();
      const stored: Record<string, FeatureState> = { [feature.id]: feature };
      storage.setItem(newUrl, JSON.stringify(stored));

      let currentUrl = FEATURE_URL;
      const config = {
        featureUrl: () => currentUrl,
        repository: () => repo,
      } as unknown as FeatureHubConfig;

      const store = new LocalSessionStore(config, storage);
      store.processUpdates([], "polling-service");
      const notifySpy = vi.spyOn(repo, "notify");

      currentUrl = newUrl;
      store.configChanged();

      expect(notifySpy).toHaveBeenCalledWith(
        SSEResultState.Features,
        [feature],
        "local-session-store",
      );
    });

    it("clears in-memory store when switching to a key with no stored data", () => {
      let currentUrl = FEATURE_URL;
      const config = {
        featureUrl: () => currentUrl,
        repository: () => repo,
      } as unknown as FeatureHubConfig;

      const store = new LocalSessionStore(config, storage);
      store.processUpdates([], "polling-service");
      store.processUpdate(makeFeature({ id: "f1" }), "polling-service");

      currentUrl = "https://edge.featurehub.io/features?apiKey=new";
      store.configChanged();

      store.processUpdates([], "polling-service");
      // new url has no data — persisting under new key should show empty store
      store.processUpdate(makeFeature({ id: "f2" }), "polling-service");
      const saved = JSON.parse(storage.getItem(currentUrl)!) as Record<string, FeatureState>;
      expect(Object.keys(saved)).toEqual(["f2"]);
    });
  });

  // feature-store.yaml local_storage_store: features evaluated for a context belong to it
  describe("with features evaluated for a context", () => {
    const contextConfig = () =>
      ({
        ...makeConfig(repo),
        sendsContext: true,
      }) as unknown as FeatureHubConfig;
    const visit = async (header: string) => {
      repo = new ClientFeatureRepository();
      new LocalSessionStore(contextConfig(), storage);
      await repo.contextChanged(header);
    };
    const send = async (...features: FeatureState[]) => {
      repo.notify(SSEResultState.Features, features, "featurehub-edge");
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    it("gives a context's features back to that context alone", async () => {
      await visit("plan=free");
      await send(makeFeature());

      await visit("plan=paid");
      expect(repo.readyness).toBe(Readyness.NotReady);
      expect(repo.feature("banana").exists).toBe(false);

      await visit("plan=free");
      expect(repo.readyness).toBe(Readyness.Ready);
      expect(repo.getFlag("banana")).toBe(true);
    });

    it("does not load what was stored without a context", async () => {
      storage.setItem(FEATURE_URL, JSON.stringify({ f1: makeFeature() }));
      await visit("plan=free");
      expect(repo.readyness).toBe(Readyness.NotReady);
    });

    it("stores under the new context once it changes, and waits for its features", async () => {
      await visit("plan=paid");
      await send(makeFeature({ value: false }));
      await visit("plan=free");
      await send(makeFeature());

      repo.notReady();
      await repo.contextChanged("plan=paid");
      expect(repo.readyness).toBe(Readyness.Stale);
      await send(makeFeature({ version: 2, value: false }));

      const versions = Array.from({ length: storage.length }, (_, i) => storage.key(i)!)
        .map((key) => JSON.parse(storage.getItem(key)!).f1.version)
        .sort();
      expect(versions).toEqual([1, 2]);
    });

    const stored = () =>
      Array.from({ length: storage.length }, (_, i) => storage.key(i)!).map(
        (key) => JSON.parse(storage.getItem(key)!) as Record<string, FeatureState>,
      );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    it.each(["readiness", "feature"])(
      "stores features under the plan they are for when a %s listener changes the plan",
      async (listener) => {
        await visit("plan=free");
        const upgrade = () => {
          repo.notReady();
          void repo.contextChanged("plan=paid");
        };
        if (listener === "readiness") {
          repo.addReadinessListener((r) => {
            if (r === Readyness.Ready) upgrade();
          });
        } else {
          repo.feature("banana").addListener(upgrade);
        }
        repo.notify(SSEResultState.Features, [makeFeature({ value: "tofu" })], "featurehub-edge");
        await settle();
        expect(stored()).toEqual([{ f1: makeFeature({ value: "tofu" }) }]);

        await visit("plan=paid");
        expect(repo.readyness).toBe(Readyness.NotReady);
        await visit("plan=free");
        expect(repo.readyness).toBe(Readyness.Ready);
      },
    );

    it("does not store an update that comes before the new plan's features as all of them", async () => {
      await visit("plan=free");
      await send(makeFeature());
      repo.notReady();
      await repo.contextChanged("plan=paid");
      repo.notify(SSEResultState.Feature, makeFeature({ version: 2 }), "featurehub-edge");
      await settle();
      expect(stored()).toEqual([{ f1: makeFeature() }]);
    });

    it("stores what is held, with an update that arrives before the context's item is known", async () => {
      await repo.contextChanged("plan=free");
      await send(makeFeature(), makeFeature({ id: "f2", key: "apple" }));
      new LocalSessionStore(contextConfig(), storage);
      repo.notify(SSEResultState.Feature, makeFeature({ version: 2 }), "featurehub-edge");
      await settle();
      expect(stored()).toEqual([
        { f1: makeFeature({ version: 2 }), f2: makeFeature({ id: "f2", key: "apple" }) },
      ]);
    });

    it("keeps features that arrive before the context's item is known", async () => {
      new LocalSessionStore(contextConfig(), storage);
      const following = repo.contextChanged("plan=free");
      await Promise.all([following, send(makeFeature())]);
      expect(storage.length).toBe(1);
    });
  });

  it("does not store a lone update as if it were the full set", async () => {
    new LocalSessionStore(makeConfig(repo), storage);
    repo.notify(SSEResultState.Feature, makeFeature(), "test");
    await new Promise((r) => setTimeout(r, 0));
    expect(storage.length).toBe(0);
  });

  it("does not store a late update over a newer version", async () => {
    new LocalSessionStore(makeConfig(repo), storage);
    repo.notify(SSEResultState.Features, [makeFeature({ version: 2, key: "omu_co" })], "test");
    repo.notify(SSEResultState.Feature, makeFeature({ version: 1, key: "omu" }), "test");
    await new Promise((r) => setTimeout(r, 0));
    expect(JSON.parse(storage.getItem(FEATURE_URL)!).f1).toMatchObject({
      version: 2,
      key: "omu_co",
    });
  });
});
