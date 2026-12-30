import { afterEach, describe, expect, it, vi } from "vitest";

import {
  EdgeFeatureHubConfig,
  type EdgeService,
  featureSnapshotConfig,
  type FeatureState,
  FeatureValueType,
  fhLog,
  Readyness,
  RolloutStrategyAttributeConditional,
  RolloutStrategyFieldType,
  SSEResultState,
  UserChangedError,
} from "../index";

const pastry = (version: number, value: string): FeatureState =>
  ({
    id: "pastry-id",
    key: "kwong-pastry",
    version,
    type: FeatureValueType.String,
    value,
    l: false,
  }) as FeatureState;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a config with no Edge URL and no API key", () => {
  it("evaluates features locally for any number of users, each with a context of their own", async () => {
    const config = new EdgeFeatureHubConfig();
    config.repository().notify(
      SSEResultState.Features,
      [
        {
          ...pastry(1, "pineapple"),
          strategies: [
            {
              id: "s1",
              value: "mango",
              attributes: [
                {
                  id: "a1",
                  conditional: RolloutStrategyAttributeConditional.Equals,
                  fieldName: "userkey",
                  type: RolloutStrategyFieldType.String,
                  values: ["ling"],
                },
              ],
            },
          ],
        } as FeatureState,
      ],
      "local-yaml",
    );

    const [ling, orm] = await Promise.all([
      config.newContext().userKey("ling").build(),
      config.newContext().userKey("orm").build(),
    ]);

    expect(ling.feature("kwong-pastry").value).toBe("mango");
    expect(orm.feature("kwong-pastry").value).toBe("pineapple");
    expect(config.feature("kwong-pastry").value).toBe("pineapple");
    expect(config.readyness).toBe(Readyness.Ready);
    config.close();
  });

  it("applies single updates and deletes after a context is built", async () => {
    const config = new EdgeFeatureHubConfig();
    const repo = config.repository();
    repo.notify(SSEResultState.Features, [pastry(1, "pineapple")], "local-yaml");
    const ling = await config.newContext().userKey("ling").build();

    repo.notify(SSEResultState.Feature, pastry(2, "mango"), "local-yaml");
    expect(ling.feature("kwong-pastry").value).toBe("mango");
    repo.notify(SSEResultState.DeleteFeature, pastry(3, "mango"), "local-yaml");
    expect(ling.feature("kwong-pastry").exists).toBe(false);
    config.close();
  });

  it("is still for one user when its own edge service is sent the context", async () => {
    const config = new EdgeFeatureHubConfig();
    const edge: EdgeService = {
      contextChange: () => Promise.resolve(),
      clientEvaluated: () => false,
      requiresReplacementOnHeaderChange: () => false,
      close: () => {},
      poll: () => Promise.resolve(),
    };
    config.edgeServiceProvider(() => edge);

    await config.newContext().userKey("ling").build();
    await expect(config.newContext().userKey("orm").build()).rejects.toThrow(UserChangedError);
    config.close();
  });
});

describe("a snapshot client that is ready before there is a context", () => {
  it.each([
    ["no attributes", "https://omu.co/features", {}],
    ["only what the URL already says", "https://omu.co/features?plan=free", { plan: "free" }],
  ])("is ready again after building a context with %s", async (_name, url, attributes) => {
    const doFetch = vi.fn(async (_url: any, init?: any) =>
      init.headers["If-None-Match"]
        ? new Response(null, { status: 304 })
        : new Response(JSON.stringify({ features: [pastry(1, "mango")], sha: "abc" }), {
            headers: { etag: '"abc"' },
          }),
    );
    const config = featureSnapshotConfig({ url, intervalMs: 0, fetch: doFetch as any });
    config.init();
    await config.waitForReady(1000);
    expect(config.readyness).toBe(Readyness.Ready);

    const ctx = config.newContext();
    ctx.attributes = attributes;
    await ctx.build();
    expect(config.readyness).toBe(Readyness.Ready);
    expect(doFetch).toHaveBeenCalledTimes(2);

    // and the same context again asks for nothing
    await ctx.build();
    expect(doFetch).toHaveBeenCalledTimes(2);
    config.close();
  });
});

describe("passive polling once FeatureHub has rejected the key", () => {
  it("logs the rejection, not every feature that is read after it", async () => {
    const poll = vi.fn(() => Promise.reject(undefined));
    const config = new EdgeFeatureHubConfig("https://omu.co", "omu/kwong/ling*orm");
    config.restPassive(5000);
    config.edgeServiceProvider(() => ({
      contextChange: () => Promise.resolve(),
      clientEvaluated: () => true,
      requiresReplacementOnHeaderChange: () => false,
      close: () => {},
      poll,
    }));
    const errors = vi.spyOn(fhLog, "error").mockImplementation(() => {});
    const context = await config.newContext().userKey("ling").build();
    const read = async () => {
      poll.mockClear();
      errors.mockClear();
      for (let i = 0; i < 5; i++) context.feature("kwong-pastry").getString();
      config.edgePollFromUsage();
      await new Promise((r) => setTimeout(r, 5));
    };

    // a failure that may pass is asked about again, and logged
    await read();
    expect(poll).toHaveBeenCalled();
    expect(errors).toHaveBeenCalled();

    config.repository().notify(SSEResultState.Failure, null, "featurehub-edge");
    expect(config.connectionFailed).toBe(true);
    await read();
    expect(poll).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    config.close();
  });
});
