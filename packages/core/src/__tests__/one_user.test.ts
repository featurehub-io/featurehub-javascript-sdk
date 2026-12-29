import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type ClientContext,
  EdgeFeatureHubConfig,
  type FeatureState,
  FeatureValueType,
  type InternalFeatureRepository,
  Readyness,
  SSEResultState,
  UserChangedError,
} from "../index";

// featurehub-protocol.yaml providers.context_change.single_context.one_user: a config that sends its context is
// for one user, and refuses another

const pastry = (value: string) =>
  ({
    id: "1",
    key: "kwong_pastry",
    version: 1,
    type: FeatureValueType.String,
    value,
  }) as FeatureState;

describe("a config with a server-evaluated key is for one user", () => {
  let config: EdgeFeatureHubConfig;
  let headers: string[];
  let repo: InternalFeatureRepository;

  function create(apiKey: string) {
    headers = [];
    config = new EdgeFeatureHubConfig("http://localhost", apiKey);
    config.edgeServiceProvider((r) => {
      repo = r;
      return {
        contextChange: async (header) => {
          headers.push(header);
          repo.notify(SSEResultState.Features, [pastry(`for ${header}`)], "test");
        },
        clientEvaluated: () => apiKey.includes("*"),
        requiresReplacementOnHeaderChange: () => false,
        close: () => {},
        poll: () => Promise.resolve(),
      };
    });
  }

  beforeEach(() => create("default/lingling"));
  afterEach(() => config.forceClose());

  const LING = "plan=free,userkey=ling";

  it.each<[string, string | undefined, (c: ClientContext) => ClientContext]>([
    ["another user", "ling", (c) => c.userKey("orm")],
    ["another user, given as attributes", "ling", (c) => ((c.attributes = { userkey: "orm" }), c)],
    ["a sign-in", undefined, (c) => c.userKey("ling")],
    ["a sign-out", "ling", (c) => c.userKey(undefined)],
    ["a sign-out with an empty key", "ling", (c) => c.userKey("")],
    // the same letters to read, but not the same characters
    ["a key equal only by Unicode equivalence", "ling\u00e9", (c) => c.userKey("linge\u0301")],
  ])("refuses %s, and stays as it was", async (_, first, change) => {
    const context = await config.newContext().userKey(first).attributeValue("plan", "free").build();
    const before = { ...context.attributes };
    const [header] = headers;

    const error = await change(context.attributeValue("plan", "paid").country("thailand" as never))
      .build()
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UserChangedError);
    expect((error as Error).message).toMatch(/close .* create a new one/i);
    expect((error as Error).message).not.toMatch(/ling|orm/);
    expect(headers).toEqual([header]);
    expect(config.readiness).toBe(Readyness.Ready);
    expect(context.attributes).toEqual(before);
    expect(context.getString("kwong_pastry")).toBe(`for ${header}`);

    // the user's own context can still change
    await context.attributeValue("plan", "paid").build();
    expect(headers).toHaveLength(2);
  });

  it("refuses another user while the first one's features are still awaited", async () => {
    const context = config.newContext().userKey("ling").attributeValue("plan", "free");
    const first = context.build();
    await expect(context.userKey("orm").build()).rejects.toThrow(UserChangedError);
    await first;
    expect(headers).toEqual([LING]);
    expect(context.attributes).toEqual({ userkey: "ling", plan: "free" });
  });

  it("takes an empty user key for none", async () => {
    const context = await config.newContext().userKey("").build();
    await context.userKey(undefined).attributeValue("plan", "free").build();
    expect(headers).toEqual(["", "plan=free"]);
  });

  it("does not take a connection made before there is a context for a user's", async () => {
    config.init();
    await config.newContext().userKey("ling").attributeValue("plan", "free").build();
    expect(headers).toEqual([LING]);
  });

  it("accepts any number of users with a client-evaluated key", async () => {
    create("default/ling*ling");
    const context = await config.newContext().userKey("ling").build();
    await context.userKey("orm").build();
    await context.userKey(undefined).build();
    expect(context.attributes).toEqual({});
  });

  // featurehub-protocol.yaml conformance another-user-after-restart: a closed config cannot be started again
  it("refuses another user once it is closed too", async () => {
    const context = await config
      .newContext()
      .userKey("ling")
      .attributeValue("plan", "free")
      .build();
    config.forceClose();

    await expect(context.userKey("orm").build()).rejects.toBeInstanceOf(UserChangedError);
    await expect(context.userKey(undefined).build()).rejects.toBeInstanceOf(UserChangedError);
    expect(context.attributes["userkey"]).toBe("ling");
    await context.attributeValue("plan", "paid").build();
    expect(headers).toEqual([LING]);
  });

  it("says which context was last built, and so who the user is", async () => {
    expect(config.builtContext).toBeUndefined();
    const context = config.newContext().userKey("ling").attributeValue("plan", "free");
    expect(config.builtContext).toBeUndefined();
    await context.build();
    expect(config.builtContext).toEqual({ userkey: "ling", plan: "free" });
    context.attributeValue("plan", "paid");
    expect(config.builtContext).toEqual({ userkey: "ling", plan: "free" });
  });

  it("gives a new config once the shared one is closed, as another user needs", () => {
    const first = EdgeFeatureHubConfig.config("http://localhost", "default/tofu");
    expect(EdgeFeatureHubConfig.config("http://localhost", "default/tofu")).toBe(first);
    first.forceClose();
    const second = EdgeFeatureHubConfig.config("http://localhost", "default/tofu");
    expect(second).not.toBe(first);
    second.forceClose();
  });
});
