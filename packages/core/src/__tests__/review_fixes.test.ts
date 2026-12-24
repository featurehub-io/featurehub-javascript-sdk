import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ClientEvalFeatureContext,
  ClientFeatureRepository,
  EdgeFeatureHubConfig,
  type EdgeService,
  FeatureHubEventSourceClient,
  FeatureHubPollingClient,
  featureSnapshotConfig,
  type FeatureState,
  FeatureValueType,
  fhLog,
  InvalidConfigurationError,
  parseUtcDateTime,
  PollingBase,
  type PollingClientProvider,
  Readyness,
  SSEResultState,
  webCryptoHexHash,
} from "../index";

const feat = (id: string, version: number, value: string, key = "ling"): FeatureState =>
  ({ id, key, version, type: FeatureValueType.String, value, l: false }) as FeatureState;

const noEdge = { poll: () => Promise.resolve(), close: () => {} } as unknown as EdgeService;

beforeEach(() => {
  vi.spyOn(fhLog, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

// featurehub-protocol.yaml repository.update_rule_other_feature
describe("a feature deleted and made again with the same key", () => {
  const holding = () => {
    const repo = new ClientFeatureRepository();
    repo.notify(SSEResultState.Features, [feat("mango", 7, "old")], "polling");
    return repo;
  };

  it("replaces the old one in a full set, whatever the versions", () => {
    const repo = holding();
    repo.notify(SSEResultState.Features, [feat("durian", 1, "new")], "polling");
    expect(repo.getString("ling")).toBe("new");
  });

  it("does not in a single update, or a store's full set, which may be out of date", () => {
    const repo = holding();
    repo.notify(SSEResultState.Feature, feat("durian", 1, "new"), "streaming");
    repo.notify(SSEResultState.Features, [feat("durian", 1, "new")], "redis-store");
    expect(repo.getString("ling")).toBe("old");
  });

  it("does not change that an older version of the same feature is refused", () => {
    const repo = holding();
    repo.notify(SSEResultState.Features, [feat("mango", 6, "older")], "polling");
    expect(repo.getString("ling")).toBe("old");
  });

  it("is told from two environments' features with the same key", async () => {
    const both = [feat("mango", 7, "old"), feat("durian", 1, "new")];
    const repo = holding();
    const listener = vi.fn();
    repo.feature("ling").addListener(listener);
    repo.notify(SSEResultState.Features, both, "polling");
    repo.catchAndReleaseMode = true;
    repo.notify(SSEResultState.Features, both, "polling");
    await repo.release();
    expect(repo.getString("ling")).toBe("old");
    expect(listener).not.toHaveBeenCalled();
  });

  it("is held by catch-and-release, in place of an update held for the old one", async () => {
    const repo = holding();
    repo.catchAndReleaseMode = true;
    repo.notify(SSEResultState.Feature, feat("mango", 8, "older"), "streaming");
    repo.notify(SSEResultState.Features, [feat("durian", 1, "new")], "polling");
    expect(repo.getString("ling")).toBe("old");

    await repo.release();
    expect(repo.getString("ling")).toBe("new");
  });
});

// feature-store.yaml read_only.repository.full_sets
it("takes the only source's full set whatever the versions", () => {
  const repo = new ClientFeatureRepository();
  repo.onlySource = "redis-store";
  repo.notify(SSEResultState.Features, [feat("1", 5, "theirs")], "local-session-store");
  repo.notify(SSEResultState.Features, [feat("1", 2, "shared")], "redis-store");
  expect(repo.getString("ling")).toBe("shared");

  // both are in the store until FeatureHub's next full set is written
  repo.notify(
    SSEResultState.Features,
    [feat("1", 2, "shared"), feat("2", 1, "made again")],
    "redis-store",
  );
  expect(repo.getString("ling")).toBe("made again");
});

describe("catch-and-release", () => {
  it("discards what it held for the previous context", async () => {
    const repo = new ClientFeatureRepository();
    repo.notify(SSEResultState.Features, [feat("1", 1, "ling 1")], "polling");
    repo.catchAndReleaseMode = true;
    repo.notify(SSEResultState.Features, [feat("1", 2, "ling 2")], "polling");

    repo.notReady();
    repo.notify(SSEResultState.Features, [feat("1", 2, "orm 2")], "polling");
    expect(repo.getString("ling")).toBe("orm 2");
    await repo.release();
    expect(repo.getString("ling")).toBe("orm 2");
  });

  it("does not hold FeatureHub's first features after a store's", () => {
    const repo = new ClientFeatureRepository();
    repo.catchAndReleaseMode = true;
    repo.notify(SSEResultState.Features, [feat("1", 1, "stored")], "redis-store");
    repo.notify(SSEResultState.Features, [feat("1", 2, "live")], "polling");
    expect(repo.getString("ling")).toBe("live");
    repo.notify(SSEResultState.Features, [feat("1", 3, "later")], "polling");
    expect(repo.getString("ling")).toBe("live");
  });

  it("takes a store's features for the new context's, until FeatureHub's replace them", async () => {
    const repo = new ClientFeatureRepository();
    repo.notify(SSEResultState.Features, [feat("1", 1, "ling's")], "polling");
    repo.catchAndReleaseMode = true;
    repo.notify(SSEResultState.Feature, feat("1", 5, "ling's, held"), "streaming");
    repo.notReady();
    repo.notify(SSEResultState.Features, [feat("1", 2, "orm's, stored")], "local-session-store");
    expect(repo.readyness).toBe(Readyness.Ready);
    await repo.release();
    expect(repo.getString("ling")).toBe("orm's, stored");

    repo.catchAndReleaseMode = true;
    const listener = vi.fn();
    repo.addPostLoadNewFeatureStateAvailableListener(listener);
    listener.mockClear();
    repo.notify(SSEResultState.Features, [feat("1", 3, "orm's")], "polling");
    expect(repo.getString("ling")).toBe("orm's");
    expect(listener).toHaveBeenCalledOnce();
  });

  it("tells the listeners of a store's update that it does not hold", () => {
    const repo = new ClientFeatureRepository();
    repo.catchAndReleaseMode = true;
    repo.notify(SSEResultState.Features, [feat("1", 1, "mango")], "redis-store");
    const listener = vi.fn();
    repo.addPostLoadNewFeatureStateAvailableListener(listener);
    listener.mockClear();

    repo.notify(SSEResultState.Features, [feat("1", 2, "durian")], "redis-store");
    expect(repo.getString("ling")).toBe("durian");
    expect(listener).toHaveBeenCalledOnce();
  });
});

// rollout-strategies.yaml matchers
describe("strategy attributes", () => {
  it.each([
    "2020-13-45",
    "2020-00-10",
    "2020-02-30",
    "2021-02-29",
    "1900-02-29",
    "2020-04-31",
    "2020-02-30T10:00:00Z",
    "2021-05-05T24:00:00Z",
    "2021-05-05T10:60:00Z",
    "2021-05-05T23:59:60Z",
    "2021-05-05T10:00:00+24:00",
    "2021-05-05T10:00:00+05:75",
    "2021-05-05T10:00:00+99:99",
  ])("do not take %s for a date", (text) => {
    expect(parseUtcDateTime(text)).toBeUndefined();
  });

  it.each([
    ["2020-02-29", "2020-02-29T00:00:00.000Z"],
    ["2000-02-29", "2000-02-29T00:00:00.000Z"],
    ["2021-05-05T23:59:59Z", "2021-05-05T23:59:59.000Z"],
    ["2021-05-05T10:00:00.25+23:59", "2021-05-04T10:01:00.250Z"],
    ["2021-05-05T10:00-0130", "2021-05-05T11:30:00.000Z"],
  ])("take %s for a date", (text, iso) => {
    expect(parseUtcDateTime(text)?.toISOString()).toBe(iso);
  });

  const matches = (attribute: object, supplied: string) => {
    const repo = new ClientFeatureRepository();
    const strategies = [
      { id: "s", value: "matched", attributes: [{ fieldName: "snack", ...attribute }] },
    ];
    repo.notify(
      SSEResultState.Features,
      [{ ...feat("1", 1, "default"), strategies } as unknown as FeatureState],
      "polling",
    );
    const context = new ClientEvalFeatureContext(repo, noEdge).attributeValue("snack", supplied);
    return context.getString("ling") === "matched";
  };

  it.each(["EQUALS", "NOT_EQUALS", "EXCLUDES"])(
    "of a type it does not know never match (%s), and never throw",
    (conditional) => {
      expect(matches({ conditional, type: "FLAVOUR", values: ["mango"] }, "mango")).toBe(false);
      expect(matches({ conditional, values: ["mango"] }, "mango")).toBe(false);
    },
  );

  it.each(["a++", "(", "[z-a]"])("match the valid patterns beside an invalid one (%s)", (bad) => {
    for (const values of [
      [bad, "^orm$"],
      ["^orm$", bad],
    ]) {
      expect(matches({ conditional: "REGEX", type: "STRING", values }, "orm")).toBe(true);
    }
  });

  // rollout-strategies.yaml mixed_ip_vectors
  it.each(["2001:db8::/32", "10.0.0.0/33", "kwong"])(
    "with an invalid block (%s) still match the valid ones, and exclude nothing",
    (invalid) => {
      for (const values of [
        [invalid, "10.0.0.0/8"],
        ["10.0.0.0/8", invalid],
      ]) {
        const ip = (conditional: string, supplied: string) =>
          matches({ conditional, type: "IP_ADDRESS", values }, supplied);
        expect([ip("EQUALS", "10.1.1.1"), ip("INCLUDES", "10.1.1.1")]).toEqual([true, true]);
        expect([ip("NOT_EQUALS", "8.8.8.8"), ip("EXCLUDES", "8.8.8.8")]).toEqual([false, false]);
      }
    },
  );

  it.each([
    ["^[\\w-\\.]+$", "kwong-pastry.co"],
    ["^[\\w-.]+$", "kwong-pastry.co"],
    ["^a\\_b$", "a_b"],
    ["^a[^]b$", "a\nb"],
    ["^\\s$", "\u00a0"],
    ["^\\s$", "\ufeff"],
    ["^\\S$", "\u0085"],
  ])("match the pattern %s", (pattern, supplied) => {
    expect(matches({ conditional: "REGEX", type: "STRING", values: [pattern] }, supplied)).toBe(
      true,
    );
  });
});

describe("a read-only config", () => {
  it.each(["ling*orm", "/ling*orm", "default//ling*orm"])(
    "refuses the API key %s, which names no environment",
    (key) => {
      expect(() => EdgeFeatureHubConfig.readOnly(key)).toThrow(InvalidConfigurationError);
    },
  );

  it("takes an environment and key alone, and only one of them", () => {
    const config = EdgeFeatureHubConfig.readOnly("kwong/ling*orm");
    expect(config.environmentId).toBe("kwong");
    expect(() => config.apiKey("fiona/ling*orm")).toThrow(InvalidConfigurationError);
  });
});

// featurehub-protocol.yaml polling_transport.context_changed.same_context
describe("asking again for the context there is", () => {
  let provider: PollingClientProvider;
  let requests: Array<{ header: string; answer: (ok: boolean) => void }>;

  beforeEach(() => {
    provider = FeatureHubPollingClient.pollingClientProvider;
    class Poller extends PollingBase {
      constructor(...[options, url, frequency, callback]: Parameters<PollingClientProvider>) {
        super(url, frequency, webCryptoHexHash, options, callback);
      }
    }
    FeatureHubPollingClient.pollingClientProvider = (...args) => new Poller(...args);
    requests = [];
    vi.stubGlobal("fetch", (_url: string, options: { headers: Record<string, string> }) => {
      const header = options.headers["x-featurehub"]!;
      return new Promise((resolve, reject) =>
        requests.push({
          header,
          answer: (ok) =>
            ok
              ? resolve(
                  new Response(JSON.stringify([{ id: "e", features: [feat("1", 1, header)] }])),
                )
              : reject(new Error("ECONNRESET")),
        }),
      );
    });
  });
  afterEach(() => {
    FeatureHubPollingClient.pollingClientProvider = provider;
    vi.unstubAllGlobals();
  });

  const requested = (count: number) => vi.waitFor(() => expect(requests.length).toBe(count));

  const forLing = async () => {
    const config = new EdgeFeatureHubConfig("http://localhost", "default/kwong/server-key");
    config.restActive(0);
    const context = config.context({});
    const built = context.attributeValue("plan", "free").build();
    await requested(1);
    requests[0]!.answer(true);
    await built;
    return context;
  };

  it("waits for the request being made", async () => {
    const context = await forLing();
    const first = context.attributeValue("plan", "paid").build();
    await requested(2);

    let again = false;
    const second = context.build().then(() => (again = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(again).toBe(false);

    requests[1]!.answer(true);
    await Promise.all([first, second]);
    expect(context.getString("ling")).toBe("plan=paid");
    expect(requests.length).toBe(2);

    await context.build(); // its features are held
    expect(requests.length).toBe(2);
  });

  it("makes another request if that one failed, with an interval of 0 too", async () => {
    const context = await forLing();
    const failed = context.attributeValue("plan", "paid").build();
    await requested(2);
    requests[1]!.answer(false);
    await failed;

    const again = context.build();
    await requested(3);
    requests[2]!.answer(true);
    await again;
    expect(context.getString("ling")).toBe("plan=paid");
  });
});

describe("the snapshot client", () => {
  const start = () => {
    const state = { down: false, requests: [] as Array<string | undefined> };
    const config = featureSnapshotConfig({
      url: "http://localhost/features",
      intervalMs: 0,
      fetch: (async (url: string, options: { headers: Record<string, string> }) => {
        const etag = options.headers["If-None-Match"];
        state.requests.push(etag);
        await new Promise((r) => setTimeout(r, 10));
        if (state.down) throw new Error("ECONNRESET");
        if (etag) return new Response(null, { status: 304 });
        const user = new URL(url).searchParams.get("plan")!;
        return new Response(JSON.stringify({ features: [feat("1", 1, user)] }), {
          headers: { etag: `"${user}"` },
        });
      }) as unknown as typeof fetch,
    });
    return { state, config, context: config.context({}) };
  };

  it("is ready again on going back to a context after another's request failed", async () => {
    const { state, config, context } = start();
    await context.attributeValue("plan", "free").build();
    state.down = true;
    await context.attributeValue("plan", "paid").build();
    expect(config.readiness).toBe(Readyness.Stale);

    state.down = false;
    await context.attributeValue("plan", "free").build();
    expect(config.readiness).toBe(Readyness.Ready);
    expect(context.getString("ling")).toBe("free");
    expect(state.requests).toEqual([undefined, undefined, undefined]);
  });

  it("waits for a context's request when asked again, and repeats one that failed", async () => {
    const { state, context } = start();
    await context.attributeValue("plan", "free").build();
    void context.attributeValue("plan", "paid").build();
    await context.build();
    expect(context.getString("ling")).toBe("paid");
    expect(state.requests.length).toBe(2);

    state.down = true;
    await context.attributeValue("plan", "trial").build();
    state.down = false;
    await context.build();
    expect(context.getString("ling")).toBe("trial");
  });
});

// featurehub-protocol.yaml featurehub_edge.streaming.last_event_id.unreadable_events
describe("a streaming event that cannot be read", () => {
  let listeners: Record<string, (e: { data: string; lastEventId: string }) => void>;
  let client: FeatureHubEventSourceClient;
  const eventSourceProvider = FeatureHubEventSourceClient.eventSourceProvider;

  beforeEach(() => {
    listeners = {};
    FeatureHubEventSourceClient.eventSourceProvider = () =>
      ({
        addEventListener: (name: string, listener: never) => (listeners[name] = listener),
        close: () => {},
      }) as never;
    client = new FeatureHubEventSourceClient(
      new EdgeFeatureHubConfig("http://localhost", "default/kwong/ling*orm"),
      new ClientFeatureRepository(),
    );
    client.init();
    send("features", [feat("1", 1, "mango")], "1");
  });
  afterEach(() => {
    client.close();
    FeatureHubEventSourceClient.eventSourceProvider = eventSourceProvider;
  });

  const send = (name: string, data: unknown, lastEventId: string) =>
    listeners[name]!({
      data: typeof data === "string" ? data : JSON.stringify(data),
      lastEventId,
    });

  it.each([
    ["feature", '{"id":"1","key":'],
    ["features", "{}"],
    ["delete_feature", "null"],
    ["feature", "[]"],
    ["features", ""],
    ["features", "[null]"],
    ["features", "[[]]"],
  ])("leaves no id to send until there is a full set (%s: %s)", (name, data) => {
    expect(client.lastEventId).toBe("1");
    send(name, data, "2");
    expect(client.lastEventId).toBeUndefined();

    send("feature", feat("2", 1, "tofu", "orm"), "3");
    send("ack", {}, "3");
    expect(client.lastEventId).toBeUndefined();

    send("features", [feat("1", 2, "durian")], "4");
    expect(client.lastEventId).toBe("4");
  });
});

it("still awaits a plan's features when a listener changes the plan as another's arrive", () => {
  const repo = new ClientFeatureRepository();
  let plan = "free";
  repo.feature("ling").addListener(() => {
    if (plan === "paid") return;
    plan = "paid";
    repo.notReady();
  });
  repo.notify(SSEResultState.Features, [feat("1", 5, "mango")], "test");
  expect(repo.readyness).toBe(Readyness.Stale);
  // the paid plan's, whatever the version
  repo.notify(SSEResultState.Features, [feat("1", 4, "durian")], "test");
  expect(repo.readyness).toBe(Readyness.Ready);
  expect(repo.getString("ling")).toBe("durian");
});

describe("a listener that follows the context", () => {
  const follower = () => ({
    connected: true,
    contextChanged: vi.fn<(header: string) => Promise<void>>(() => Promise.resolve()),
    deleteFeature: () => {},
    processUpdate: () => {},
    processUpdates: () => {},
    configChanged: () => {},
    close: () => {},
  });

  it("is told each context once, before or after it is registered, and may fail", async () => {
    const config = new EdgeFeatureHubConfig("http://localhost", "default/kwong/server-key");
    config.edgeServiceProvider(
      () =>
        ({
          ...noEdge,
          contextChange: () => Promise.resolve(),
          requiresReplacementOnHeaderChange: () => false,
        }) as EdgeService,
    );
    const early = follower();
    early.contextChanged.mockRejectedValue(new Error("chago"));
    config.repository().registerRawUpdateFeatureListener(early);
    const context = await config.context({}).attributeValue("plan", "free").build();
    await context.build();
    expect(early.contextChanged.mock.calls).toEqual([["plan=free"]]);

    const late = follower();
    config.repository().registerRawUpdateFeatureListener(late);
    expect(late.contextChanged.mock.calls).toEqual([["plan=free"]]);
  });
});

it("asks again with passive polling when a feature that is not held is read, until closed", async () => {
  const config = new EdgeFeatureHubConfig("http://localhost", "default/kwong/ling*orm");
  const poll = vi.fn(() => Promise.resolve());
  config.edgeServiceProvider(() => ({ ...noEdge, poll }) as EdgeService);
  config.restPassive();
  config.init();
  const context = config.context({});
  const read = async () => {
    poll.mockClear();
    context.getString("ling");
    await new Promise((resolve) => setTimeout(resolve, 0));
    return poll.mock.calls.length > 0;
  };
  expect(await read()).toBe(true);

  config.restActive();
  expect(await read()).toBe(false);

  config.restPassive();
  config.forceClose();
  expect(await read()).toBe(false);
});

it("keeps the features held, with no unhandled rejection, when a refresh from usage fails", async () => {
  const config = new EdgeFeatureHubConfig("http://localhost", "default/kwong/ling*orm");
  let failing: () => Promise<void> = () => Promise.resolve();
  config.restPassive();
  config.edgeServiceProvider(() => ({ ...noEdge, poll: () => failing() }) as EdgeService);
  config.init();
  config.repository().notify(SSEResultState.Features, [feat("1", 1, "mango")], "test");
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  try {
    for (const poll of [
      () => Promise.reject(new Error("503")),
      () => {
        throw new Error("chago");
      },
    ]) {
      failing = poll;
      expect(config.context({}).getString("ling")).toBe("mango");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", unhandled);
    config.forceClose();
  }
});

// featurehub-protocol.yaml transport.one_connection
describe("once the config is closed, nothing connects", () => {
  const eventSourceProvider = FeatureHubEventSourceClient.eventSourceProvider;
  const pollingProvider = FeatureHubPollingClient.pollingClientProvider;
  afterEach(() => {
    FeatureHubEventSourceClient.eventSourceProvider = eventSourceProvider;
    FeatureHubPollingClient.pollingClientProvider = pollingProvider;
    vi.unstubAllGlobals();
  });

  it.each([
    ["streaming", "ling*orm"],
    ["streaming", "server-key"],
    ["restActive", "ling*orm"],
    ["restActive", "server-key"],
    ["restPassive", "server-key"],
  ] as const)("%s, %s", async (mode, key) => {
    let connections = 0;
    FeatureHubEventSourceClient.eventSourceProvider = () => {
      connections++;
      return {
        addEventListener: (name: string, listener: (e: unknown) => void) => {
          if (name === "features") setTimeout(() => listener({ data: "[]", lastEventId: "" }));
        },
        close: () => {},
      } as never;
    };
    class Poller extends PollingBase {
      constructor(...[options, url, frequency, callback]: Parameters<PollingClientProvider>) {
        super(url, frequency, webCryptoHexHash, options, callback);
      }
    }
    FeatureHubPollingClient.pollingClientProvider = (...args) => new Poller(...args);
    vi.stubGlobal("fetch", async () => {
      connections++;
      return new Response("[]");
    });

    const config = new EdgeFeatureHubConfig("http://localhost", `default/kwong/${key}`);
    mode === "streaming" ? config.streaming() : config[mode](5000);
    const context = config.context({}).attributeValue("plan", "free");
    await context.build();
    await vi.waitFor(() => expect(connections).toBeGreaterThan(0));

    config.forceClose();
    connections = 0;
    context.getString("ling");
    await context.attributeValue("plan", "paid").build();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(connections).toBe(0);
  });
});
