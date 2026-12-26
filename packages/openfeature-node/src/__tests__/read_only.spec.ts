import { ErrorCode, OpenFeature, ProviderEvents, ProviderStatus } from "@openfeature/server-sdk";
import {
  EdgeFeatureHubConfig,
  type FeatureState,
  FeatureValueType,
  SSEResultState,
} from "featurehub-javascript-node-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FeatureHubProvider, type FeatureHubProviderOptions } from "../provider";

const KEY = "lingling/kwong/ling*orm";

const features = [
  { id: "ling", key: "ling", version: 1, type: FeatureValueType.String, value: "mango" },
] as FeatureState[];

// feature-store.yaml read_only, with a store the test drives
describe("the provider in read-only mode", () => {
  const close = vi.fn();
  let config: EdgeFeatureHubConfig;

  const options = (extra: FeatureHubProviderOptions = {}): FeatureHubProviderOptions => ({
    readOnly: true,
    waitForReadyMs: 50,
    configFactory: ({ host, apiKey }) => {
      expect(host).toBeUndefined();
      config = EdgeFeatureHubConfig.readOnly(apiKey);
      config.addReadOnlyStore({ close });
      return config;
    },
    ...extra,
  });

  afterEach(async () => {
    await OpenFeature.clearProviders();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    close.mockClear();
  });

  it("times out, keeps its store, and becomes ready when features appear", async () => {
    vi.stubEnv("FEATUREHUB_EDGE_URL", "http://localhost:8085");
    vi.stubEnv("FEATUREHUB_CLIENT_API_KEY", KEY);
    const fetched = vi.spyOn(globalThis, "fetch");
    // the transport options are ignored, even one that is otherwise an error
    const provider = new FeatureHubProvider(options({ pollIntervalMs: -1 }));
    const client = OpenFeature.getClient();
    const ready = vi.fn();
    client.addHandler(ProviderEvents.Ready, ready);

    await expect(OpenFeature.setProviderAndWait(provider)).rejects.toThrow(/did not become ready/);
    expect(close).not.toHaveBeenCalled();
    ready.mockClear();

    config.repository().notify(SSEResultState.Features, features, "redis-store");
    await vi.waitFor(() => expect(ready).toHaveBeenCalled());
    expect(client.providerStatus).toBe(ProviderStatus.READY);
    expect(await client.getStringValue("ling", "none")).toBe("mango");
    expect(fetched).not.toHaveBeenCalled();

    await OpenFeature.clearProviders();
    expect(close).toHaveBeenCalledOnce();
  });

  it("refuses a missing or server-evaluated key, and having no way to add a store", () => {
    vi.stubEnv("FEATUREHUB_CLIENT_API_KEY", "");
    vi.stubEnv("FEATUREHUB_SERVER_API_KEY", KEY);
    expect(() => new FeatureHubProvider(options())).toThrow(/client-evaluated/);
    expect(() => new FeatureHubProvider(options({ apiKey: "lingling/kwong/orm" }))).toThrow(
      /client-evaluated/,
    );
    expect(() => new FeatureHubProvider({ readOnly: true, apiKey: KEY })).toThrow(/configFactory/);
  });

  it("refuses a config that is not read-only, or has no store", async () => {
    const connected = new EdgeFeatureHubConfig("http://localhost:8085", KEY);
    await expect(
      new FeatureHubProvider(options({ apiKey: KEY, configFactory: () => connected })).initialize(),
    ).rejects.toThrow(/read-only config/);
    expect(connected.isClosed).toBe(true);

    const storeless = new FeatureHubProvider(
      options({ apiKey: KEY, configFactory: () => EdgeFeatureHubConfig.readOnly(KEY) }),
    );
    await expect(storeless.initialize()).rejects.toThrow(/shared store/);
    const details = await storeless.resolveStringEvaluation("ling", "none", {}, console);
    expect(details.errorCode).toBe(ErrorCode.PROVIDER_NOT_READY);
  });

  it("is not chosen by leaving out the host", () => {
    vi.stubEnv("FEATUREHUB_EDGE_URL", "");
    expect(() => new FeatureHubProvider(options({ apiKey: KEY, readOnly: false }))).toThrow(
      /only one was given/,
    );
  });
});
