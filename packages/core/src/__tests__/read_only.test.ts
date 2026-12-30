import { afterEach, describe, expect, it, vi } from "vitest";

import {
  defaultEdgeTypeProviderConfig,
  EdgeFeatureHubConfig,
  EdgeType,
  type FeatureState,
  FeatureValueType,
  InvalidConfigurationError,
  Readyness,
  SSEResultState,
} from "../index";

// feature-store.yaml read_only
describe("a read-only config", () => {
  const defaults = { ...defaultEdgeTypeProviderConfig };
  afterEach(() => Object.assign(defaultEdgeTypeProviderConfig, defaults));

  const withStore = () => {
    const config = EdgeFeatureHubConfig.readOnly("lingling/kwong/ling*orm");
    const store = { close: vi.fn() };
    config.addReadOnlyStore(store);
    return { config, store };
  };

  it("needs a client-evaluated API key", () => {
    expect(() => EdgeFeatureHubConfig.readOnly()).toThrow(InvalidConfigurationError);
    expect(() => EdgeFeatureHubConfig.readOnly("")).toThrow(InvalidConfigurationError);
    expect(() => EdgeFeatureHubConfig.readOnly("lingling/kwong/orm")).toThrow(
      InvalidConfigurationError,
    );
  });

  it("needs a shared store before it is used", async () => {
    const config = EdgeFeatureHubConfig.readOnly("lingling/kwong/ling*orm");
    expect(() => config.init()).toThrow(InvalidConfigurationError);
    expect(() => config.newContext()).toThrow(InvalidConfigurationError);
    await expect(config.waitForReady(0)).rejects.toThrow(InvalidConfigurationError);
  });

  it("is not chosen by leaving out the host", () => {
    const config = new EdgeFeatureHubConfig(undefined, "lingling/kwong/ling*orm");
    expect(config.isReadOnly).toBe(false);
    expect(config.getApiKeys()).toEqual([]);
  });

  it("never connects, whatever the host, edge service and connection mode", async () => {
    // FEATUREHUB_CONNECT_TYPE without an interval, which is an error for a config that polls
    defaultEdgeTypeProviderConfig.defaultEdgeProvider = EdgeType.REST_ACTIVE;
    defaultEdgeTypeProviderConfig.defaultTimeoutInMilliseconds = undefined;
    const config = new EdgeFeatureHubConfig("http://localhost:8085", "lingling/kwong/ling*orm", {
      readOnly: true,
    });
    config.addReadOnlyStore({ close: () => {} });
    const edge = vi.fn();
    config.edgeServiceProvider(edge);

    config.init();
    await config.newContext(undefined, edge).userKey("orm").build();

    expect(edge).not.toHaveBeenCalled();
    expect([config.getHost(), config.url(), config.featureUrl()]).toEqual(["", "", ""]);
    expect(config.environmentId).toBe("kwong");
  });

  it("evaluates the store's features here, for each context", async () => {
    const { config } = withStore();
    config.repository().notify(
      SSEResultState.Features,
      [
        {
          id: "chago",
          key: "chago",
          version: 1,
          type: FeatureValueType.String,
          value: "char-siu",
          strategies: [
            {
              id: "orm-only",
              value: "tofu",
              attributes: [
                { conditional: "EQUALS", fieldName: "userkey", values: ["orm"], type: "STRING" },
              ],
            },
          ],
        } as unknown as FeatureState,
      ],
      "redis-store",
    );

    expect(await config.waitForReady(0)).toBe(Readyness.Ready);
    expect(config.newContext().userKey("orm").getString("chago")).toBe("tofu");
    expect(config.newContext().userKey("ling").getString("chago")).toBe("char-siu");
  });

  it("is not held back by catch-and-release", () => {
    const { config } = withStore();
    const repository = config.repository();
    repository.catchAndReleaseMode = true;
    const load = (version: number, value: string) =>
      repository.notify(
        SSEResultState.Features,
        [{ id: "ling", key: "ling", version, type: FeatureValueType.String, value }],
        "redis-store",
      );
    load(1, "mango");
    load(2, "durian");
    expect(repository.getString("ling")).toBe("durian");

    // FeatureHub answering starts it, for a store too
    repository.notify(
      SSEResultState.Features,
      [{ id: "ling", key: "ling", version: 2, type: FeatureValueType.String, value: "durian" }],
      "featurehub-edge",
    );
    load(3, "tofu");
    expect(repository.getString("ling")).toBe("durian");
  });

  it("closes its store", () => {
    const { config, store } = withStore();
    config.init();
    config.close();
    config.forceClose();
    expect(store.close).toHaveBeenCalledOnce();
  });
});
