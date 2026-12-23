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
      store.processUpdate(makeFeature({ id: "f1", value: true }), "streaming-service");
      store.processUpdate(makeFeature({ id: "f1", value: false }), "streaming-service");

      const saved = JSON.parse(storage.getItem(FEATURE_URL)!) as Record<string, FeatureState>;
      expect(saved["f1"]!.value).toBe(false);
    });

    it("drops updates from local-session-store source", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdate(makeFeature(), "local-session-store");
      expect(storage.getItem(FEATURE_URL)).toBeNull();
    });
  });

  describe("delete", () => {
    it("is a no-op — does not remove the feature from session storage", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      store.processUpdate(makeFeature({ id: "f1" }), "polling-service");

      const before = storage.getItem(FEATURE_URL);
      store.deleteFeature(makeFeature({ id: "f1" }), "polling-service");
      expect(storage.getItem(FEATURE_URL)).toBe(before);
    });

    it("is a no-op for a feature that does not exist", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
      expect(() =>
        store.deleteFeature(makeFeature({ id: "unknown" }), "polling-service"),
      ).not.toThrow();
    });
  });

  describe("configChanged", () => {
    it("does nothing when featureUrl has not changed", () => {
      const config = makeConfig(repo);
      const store = new LocalSessionStore(config, storage);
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
      store.processUpdate(makeFeature({ id: "f1" }), "polling-service");

      currentUrl = "https://edge.featurehub.io/features?apiKey=new";
      store.configChanged();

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
      await visit("userkey=ling");
      await send(makeFeature());

      await visit("userkey=orm");
      expect(repo.readyness).toBe(Readyness.NotReady);
      expect(repo.feature("banana").exists).toBe(false);

      await visit("userkey=ling");
      expect(repo.readyness).toBe(Readyness.Ready);
      expect(repo.getFlag("banana")).toBe(true);
    });

    it("does not load what was stored without a context", async () => {
      storage.setItem(FEATURE_URL, JSON.stringify({ f1: makeFeature() }));
      await visit("userkey=ling");
      expect(repo.readyness).toBe(Readyness.NotReady);
    });

    it("stores under the new context once it changes, and waits for its features", async () => {
      await visit("userkey=orm");
      await send(makeFeature({ value: false }));
      await visit("userkey=ling");
      await send(makeFeature());

      repo.notReady();
      await repo.contextChanged("userkey=orm");
      expect(repo.readyness).toBe(Readyness.Stale);
      await send(makeFeature({ version: 2, value: false }));

      const versions = Array.from({ length: storage.length }, (_, i) => storage.key(i)!)
        .map((key) => JSON.parse(storage.getItem(key)!).f1.version)
        .sort();
      expect(versions).toEqual([1, 2]);
    });

    it("keeps features that arrive before the context's item is known", async () => {
      new LocalSessionStore(contextConfig(), storage);
      const following = repo.contextChanged("userkey=ling");
      await Promise.all([following, send(makeFeature())]);
      expect(storage.length).toBe(1);
    });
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
