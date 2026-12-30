import { afterEach, describe, expect, it, vi } from "vitest";

// feature-store.yaml read_only.configuration: what a read-only config takes from the environment
describe("a read-only node config", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function sdkWith(client: string, server: string) {
    vi.stubEnv("FEATUREHUB_EDGE_URL", "http://localhost:8085");
    vi.stubEnv("FEATUREHUB_CLIENT_API_KEY", client);
    vi.stubEnv("FEATUREHUB_SERVER_API_KEY", server);
    vi.resetModules();
    return await import("../index");
  }

  it("uses FEATUREHUB_CLIENT_API_KEY, and not FEATUREHUB_EDGE_URL", async () => {
    const { EdgeFeatureHubConfig } = await sdkWith("lingling/kwong/ling*orm", "lingling/kwong/orm");
    const config = EdgeFeatureHubConfig.readOnly();
    expect(config).toBeInstanceOf(EdgeFeatureHubConfig);
    expect([config.isReadOnly, config.getHost(), config.getApiKeys()]).toEqual([
      true,
      "",
      ["lingling/kwong/ling*orm"],
    ]);
    expect(EdgeFeatureHubConfig.readOnly("omu/uni/fi*ona").environmentId).toBe("uni");
  });

  it.each([
    ["FEATUREHUB_CONNECT_INTERVAL", "kwong"],
    ["FEATUREHUB_CONNECT_TYPE", "kwong"],
    ["FEATUREHUB_POLLING_INTERVAL", "kwong"],
  ])("ignores an invalid %s, which other configs refuse", async (name, value) => {
    vi.stubEnv(name, value);
    const { EdgeFeatureHubConfig } = await sdkWith("lingling/kwong/ling*orm", "");
    expect(EdgeFeatureHubConfig.readOnly().isReadOnly).toBe(true);
    expect(() => new EdgeFeatureHubConfig()).toThrow(name);
    expect(() => EdgeFeatureHubConfig.config()).toThrow(name);
  });

  it("does not use FEATUREHUB_SERVER_API_KEY", async () => {
    const { EdgeFeatureHubConfig } = await sdkWith("", "lingling/kwong/orm");
    expect(() => EdgeFeatureHubConfig.readOnly()).toThrow(/needs an API key/);
  });
});
