import { ErrorCode, OpenFeature, ProviderEvents, ProviderStatus } from "@openfeature/server-sdk";
import {
  DefaultUsagePlugin,
  EdgeFeatureHubConfig,
  type EdgeService,
  EdgeType,
  FeatureHubEventSourceClient,
  type FeatureRolloutStrategy,
  type FeatureState,
  FeatureValueType,
  type InternalFeatureRepository,
  setTestPolling,
  SSEResultState,
  type UsageEvent,
} from "featurehub-javascript-node-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FeatureHubProvider } from "../provider";

// The provider against the real OpenFeature server SDK and the real FeatureHub SDK, with an edge service
// that answers each context's request from a script, so the repository's protocol behaviour
// (featurehub-protocol.yaml repository, providers.events) reaches OpenFeature as it would from Edge.

type Answer =
  | Array<FeatureState>
  | "fail"
  | { features: Array<FeatureState>; then: "stale" | "fail" }
  /** Edge answers once `after` settles (never, if it never does) */
  | { features: Array<FeatureState>; after: Promise<unknown> };

class ScriptedEdge implements EdgeService {
  readonly headers: string[] = [];

  constructor(
    private readonly repo: InternalFeatureRepository,
    private readonly answers: Record<string, Answer>,
  ) {}

  async contextChange(header: string): Promise<void> {
    this.headers.push(header);
    const answer = this.answers[header];
    if (answer === undefined) return;

    if (!Array.isArray(answer) && typeof answer === "object" && "after" in answer) {
      await answer.after;
      this.repo.notify(SSEResultState.Features, answer.features, "test");
    } else if (answer === "fail") {
      this.repo.notify(SSEResultState.Failure, null, "test");
    } else if (Array.isArray(answer)) {
      this.repo.notify(SSEResultState.Features, answer, "test");
    } else {
      this.repo.notify(SSEResultState.Features, answer.features, "test");
      if (answer.then === "stale") this.repo.markEnvironmentStale();
      else this.repo.notify(SSEResultState.Failure, null, "test");
    }
  }

  clientEvaluated(): boolean {
    return false;
  }

  requiresReplacementOnHeaderChange(): boolean {
    return false;
  }

  close(): void {}

  poll(): Promise<void> {
    return Promise.resolve();
  }
}

const feature = (
  key: string,
  value: string | null,
  version = 1,
  extra: Partial<FeatureState> = {},
): FeatureState =>
  ({
    id: `${key}-id`,
    key,
    version,
    type: FeatureValueType.String,
    value,
    l: false,
    ...extra,
  }) as FeatureState;

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

let domainCount = 0;

function setup(answers: Record<string, Answer>, waitForReadyMs = 1000) {
  const domain = `kwong-pastry-${++domainCount}`;
  let config: EdgeFeatureHubConfig | undefined;
  let edge: ScriptedEdge | undefined;

  const provider = new FeatureHubProvider({
    host: "http://localhost:8085",
    // server-evaluated: each OpenFeature context is a context change in the repository
    apiKey: "default/env-ling/lingorm",
    waitForReadyMs,
    configFactory: (options) => {
      config = new EdgeFeatureHubConfig(options.host, options.apiKey);
      config.edgeServiceProvider((repo) => {
        edge = new ScriptedEdge(repo, answers);
        return edge;
      });
      return config;
    },
  });

  const client = OpenFeature.getClient(domain);
  const events: string[] = [];
  const changed: string[] = [];
  for (const event of [
    ProviderEvents.Ready,
    ProviderEvents.Stale,
    ProviderEvents.Error,
    ProviderEvents.ConfigurationChanged,
  ]) {
    client.addHandler(event, (details) => {
      events.push(event);
      if (event === ProviderEvents.ConfigurationChanged) {
        changed.push(...((details as { flagsChanged?: string[] } | undefined)?.flagsChanged ?? []));
      }
    });
  }

  return {
    domain,
    provider,
    client,
    events,
    changed,
    repo: () => config!.repository(),
    config: () => config,
    requests: () => edge!.headers,
    start: () => OpenFeature.setProviderAndWait(domain, provider),
  };
}

describe("FeatureHubProvider against the FeatureHub SDK's protocol behaviour", () => {
  afterEach(async () => {
    await OpenFeature.clearProviders();
  });

  it("follows a context change with no further lifecycle event", async () => {
    const t = setup({
      "": [feature("kwong_pastry", "omu&co")],
      "userkey=lingling": [feature("kwong_pastry", "keep silent")],
    });
    await t.start();

    const details = await t.client.getStringDetails("kwong_pastry", "chago", {
      targetingKey: "lingling",
    });

    expect(details.value).toBe("keep silent");
    expect(details.errorCode).toBeUndefined();
    await tick();
    // the context change went Ready -> Stale -> Ready: not a new READY
    expect(t.events).toEqual([ProviderEvents.Ready]);
  });

  it("goes STALE once when the connection fails after features, still resolving the last ones", async () => {
    const t = setup({ "": [feature("kwong_pastry", "omu&co")] });
    await t.start();

    t.repo().notify(SSEResultState.Failure, null, "test");
    t.repo().notify(SSEResultState.Failure, null, "test");
    await tick();

    expect(t.events).toEqual([ProviderEvents.Ready, ProviderEvents.Stale]);
    expect(t.client.providerStatus).toBe(ProviderStatus.STALE);
    const details = await t.client.getStringDetails("kwong_pastry", "chago");
    expect(details.value).toBe("omu&co");
    expect(details.errorCode).toBeUndefined();
  });

  it("goes STALE when a context change is answered by a failure, and does not give the old context's values", async () => {
    const t = setup({ "": [feature("kwong_pastry", "omu&co")], "userkey=orm": "fail" });
    await t.start();

    const details = await t.client.getStringDetails("kwong_pastry", "chago", {
      targetingKey: "orm",
    });
    await tick();

    // readiness was already Stale for the context change: only the connection event tells it
    expect(t.events).toEqual([ProviderEvents.Ready, ProviderEvents.Stale]);
    // the features held are the empty context's, not orm's
    expect(details.value).toBe("chago");
    expect(details.errorCode).toBe(ErrorCode.PROVIDER_NOT_READY);
    expect(details.errorMessage).toContain("has stopped sending features");

    // nor on a later resolution for the same context
    const again = await t.client.getStringDetails("kwong_pastry", "chago", { targetingKey: "orm" });
    expect(again.value).toBe("chago");
    expect(again.errorCode).toBe(ErrorCode.PROVIDER_NOT_READY);
  });

  it("has one active context: a resolution for another waits its turn, then gets its own features", async () => {
    let answer: (value?: unknown) => void = () => {};
    const after = new Promise((resolve) => (answer = resolve));
    const t = setup({
      "": [feature("kwong_pastry", "omu&co")],
      "plan=free": { features: [feature("kwong_pastry", "always wonder")], after },
      "plan=paid": [feature("kwong_pastry", "keep silent")],
    });
    await t.start();
    const read = (plan?: string) =>
      t.client.getStringDetails("kwong_pastry", "chago", plan ? { plan } : {});

    // even the context whose features are still held waits, once a change has started
    const reads = [read("free"), read("paid"), read("free"), read()];
    await tick();
    expect(t.requests()).toEqual(["", "plan=free"]);

    answer();
    const results = await Promise.all(reads);

    expect(results.map((d) => d.value)).toEqual([
      "always wonder",
      "keep silent",
      "always wonder",
      "omu&co",
    ]);
    expect(results.every((d) => d.errorCode === undefined)).toBe(true);
  });

  it("is not ready for a context whose features are late, and never gives them to another context", async () => {
    let answer: (value?: unknown) => void = () => {};
    const after = new Promise((resolve) => (answer = resolve));
    const t = setup(
      {
        "": [feature("kwong_pastry", "omu&co")],
        "plan=free": [feature("kwong_pastry", "always wonder")],
        "plan=paid": { features: [feature("kwong_pastry", "keep silent", 2)], after },
      },
      100,
    );
    await t.start();
    const read = (plan: string) => t.client.getStringDetails("kwong_pastry", "chago", { plan });

    expect((await read("free")).value).toBe("always wonder");
    expect(await read("paid")).toMatchObject({
      value: "chago",
      errorCode: ErrorCode.PROVIDER_NOT_READY,
    });
    // waited for again, but not asked for again
    expect((await read("paid")).errorCode).toBe(ErrorCode.PROVIDER_NOT_READY);
    expect(t.requests()).toEqual(["", "plan=free", "plan=paid"]);

    answer();
    await tick();
    expect((await read("paid")).value).toBe("keep silent");
    expect(t.requests()).toHaveLength(3);

    // the features held are for paid now, so those for free are fetched
    await read("free");
    expect(t.requests().at(-1)).toBe("plan=free");
  });

  it("gives a newer plan a wait of its own when FeatureHub never answers for the older one", async () => {
    const t = setup(
      {
        "": [feature("kwong_pastry", "omu&co")],
        "plan=paid": { features: [], after: new Promise(() => {}) },
        "plan=gold": {
          features: [feature("kwong_pastry", "always wonder", 2)],
          after: new Promise((resolve) => setTimeout(resolve, 400)),
        },
      },
      300,
    );
    await t.start();
    const read = (plan: string) => t.client.getStringDetails("kwong_pastry", "chago", { plan });

    const started = Date.now();
    const paid = read("paid");
    await tick();
    const gold = [read("gold"), read("gold")]; // answered 400ms after this plan is first known, 100ms into its wait

    expect((await paid).errorCode).toBe(ErrorCode.PROVIDER_NOT_READY);
    expect(Date.now() - started).toBeLessThan(450);
    expect((await Promise.all(gold)).map((d) => d.value)).toEqual([
      "always wonder",
      "always wonder",
    ]);
    expect(t.requests()).toEqual(["", "plan=paid", "plan=gold"]);
  });

  it("makes one request, and has one wait, for all the reads of a plan", async () => {
    const t = setup(
      {
        "": [feature("kwong_pastry", "omu&co")],
        "plan=paid": { features: [], after: new Promise(() => {}) },
        "plan=gold": { features: [], after: new Promise(() => {}) },
      },
      200,
    );
    await t.start();
    const started = Date.now();
    const ended: Record<string, number> = {};
    const read = async (plan: string, name: string) => {
      const details = await t.client.getStringDetails("kwong_pastry", "chago", { plan });
      ended[name] = Date.now() - started;
      return details.errorCode;
    };

    const reads = [read("paid", "paid"), read("gold", "gold"), read("paid", "paid again")];
    await new Promise((resolve) => setTimeout(resolve, 120));
    reads.push(read("paid", "paid late"), read("gold", "gold late"));

    expect(new Set(await Promise.all(reads))).toEqual(new Set([ErrorCode.PROVIDER_NOT_READY]));
    for (const name of ["paid", "paid again", "paid late"]) expect(ended[name]).toBeLessThan(300);
    for (const name of ["gold", "gold late"]) {
      expect(ended[name]).toBeGreaterThan(350);
      expect(ended[name]).toBeLessThan(550);
    }
    expect(t.requests()).toEqual(["", "plan=paid", "plan=gold"]);
  });

  it("asks for none of the plans still waiting once it is closed", async () => {
    const never = new Promise(() => {});
    const t = setup(
      {
        "": [feature("kwong_pastry", "omu&co")],
        "plan=paid": { features: [], after: never },
        "plan=gold": { features: [], after: never },
      },
      300,
    );
    await t.start();
    const reads = ["paid", "gold"].map((plan) =>
      t.client.getStringDetails("kwong_pastry", "chago", { plan }),
    );
    await tick();
    const requests = t.requests();
    await t.provider.onClose();

    for (const details of await Promise.all(reads)) {
      expect(details).toMatchObject({ value: "chago", errorCode: ErrorCode.PROVIDER_NOT_READY });
    }
    expect(requests).toEqual(["", "plan=paid"]);
  });

  it("never gives a read the value of the provider's next start", async () => {
    const t = setup({
      "": [feature("kwong_pastry", "omu&co")],
      "plan=paid": [feature("kwong_pastry", "keep silent", 2)],
      "plan=gold": [feature("kwong_pastry", "always wonder", 3)],
    });
    await t.start();
    // as the wait for paid ends, and before the value is read, the provider is closed and has gold
    const internals = t.provider as unknown as {
      holdContext: (...args: unknown[]) => Promise<void>;
      config: EdgeFeatureHubConfig | undefined;
      sharedContext: unknown;
      heldSignature: string | undefined;
      activeSignature: string | undefined;
    };
    const hold = internals.holdContext.bind(t.provider);
    internals.holdContext = async (...args) => {
      await hold(...args);
      const other = new EdgeFeatureHubConfig("http://localhost:8085", "default/env-ling/lingorm");
      internals.config = other;
      internals.activeSignature = internals.heldSignature = "plan=gold";
    };
    const details = await t.client.getStringDetails("kwong_pastry", "chago", { plan: "paid" });
    expect(details).toMatchObject({ value: "chago", errorCode: ErrorCode.PROVIDER_NOT_READY });
  });

  it.each(["readiness", "a raw update", "a feature"])(
    "gives a read its own plan's value when a listener told of %s reads the flag for a newer plan",
    async (kind) => {
      const t = setup({
        "": [feature("kwong_pastry", "omu&co")],
        "plan=paid": [feature("kwong_pastry", "keep silent", 2)],
        "plan=gold": [feature("kwong_pastry", "always wonder", 3)],
      });
      await t.start();
      const read = (plan: string) => t.client.getStringDetails("kwong_pastry", "chago", { plan });
      let gold: ReturnType<typeof read> | undefined;
      let listening = false; // a listener is also told of what there is when it is added
      const listener = () => {
        if (listening) gold ??= read("gold");
      };
      const repo = t.repo();
      const told = {
        readiness: () => repo.addReadinessListener(listener),
        "a raw update": () =>
          (repo as InternalFeatureRepository).registerRawUpdateFeatureListener({
            connected: true,
            processUpdates: listener,
            processUpdate: listener,
            deleteFeature: listener,
            close: () => {},
            configChanged: () => {},
          }),
        "a feature": () => repo.feature("kwong_pastry").addListener(listener),
      }[kind]!;
      told();
      listening = true;
      const reading = read("paid");

      expect((await reading).value).toBe("keep silent");
      expect((await gold!).value).toBe("always wonder");
      expect((await read("gold")).value).toBe("always wonder");
    },
  );

  it("serves only the context whose features it holds once the connection has stopped", async () => {
    const t = setup({
      "": [feature("kwong_pastry", "omu&co")],
      "plan=free": [feature("kwong_pastry", "always wonder")],
    });
    await t.start();
    const read = (plan: string) => t.client.getStringDetails("kwong_pastry", "chago", { plan });
    await read("free");

    t.repo().notify(SSEResultState.Failure, null, "test");

    expect((await read("paid")).errorCode).toBe(ErrorCode.PROVIDER_NOT_READY);
    expect((await read("free")).value).toBe("always wonder");
    expect(t.requests()).toEqual(["", "plan=free"]);
  });

  it("fails initialisation on an initial context it cannot send, leaving no connection behind", async () => {
    const t = setup({ "": [feature("kwong_pastry", "omu&co")] });
    OpenFeature.setContext({ targetingKey: "lingling", shop: { name: "omu&co" } as never });

    try {
      await expect(t.start()).rejects.toThrow("shop");
      const config = t.config();
      expect(config === undefined || config.isClosed).toBe(true);
    } finally {
      await OpenFeature.setContext({});
    }
  });

  it("fails initialisation within waitForReadyMs when the initial context is never answered", async () => {
    const t = setup({ "": { features: [], after: new Promise(() => {}) } });
    const started = Date.now();

    await expect(t.start()).rejects.toThrow("did not become ready");

    expect(Date.now() - started).toBeLessThan(2500);
  });

  it("initialises when the environment goes stale with the first features, then goes STALE", async () => {
    const t = setup({ "": { features: [feature("kwong_pastry", "omu&co")], then: "stale" } });

    await t.start();
    await tick();

    expect(t.events).toEqual([ProviderEvents.Ready, ProviderEvents.Stale]);
    expect(t.client.providerStatus).toBe(ProviderStatus.STALE);
    expect(await t.client.getStringValue("kwong_pastry", "chago")).toBe("omu&co");
  });

  it("fails as fatal when the connection is rejected before any features", async () => {
    const t = setup({ "": "fail" });

    await expect(t.start()).rejects.toThrow();

    expect(t.client.providerStatus).toBe(ProviderStatus.FATAL);
    const details = await t.client.getStringDetails("kwong_pastry", "chago");
    expect(details.value).toBe("chago");
    expect(details.errorCode).toBe(ErrorCode.PROVIDER_FATAL);
  });

  it("reports a feature a later full set no longer holds as changed", async () => {
    const t = setup({
      "": [feature("kwong_pastry", "omu&co"), feature("always_wonder", "ormkorn")],
    });
    await t.start();

    t.repo().notify(SSEResultState.Features, [feature("kwong_pastry", "omu&co")], "test");
    await tick();

    expect(t.changed).toEqual(["always_wonder"]);
  });

  it("reports the strategy the server applied (v) as TARGETING_MATCH, with the properties as metadata", async () => {
    const t = setup({
      "": [feature("kwong_pastry", "plain")],
      "userkey=lingling": [
        feature("kwong_pastry", "mango", 4, { v: "chago", fp: { shop: "omu&co" } }),
        feature("always_wonder", null, 2, { v: "ormkorn" }),
      ],
    });
    await t.start();

    const targeted = await t.client.getStringDetails("kwong_pastry", "plain", {
      targetingKey: "lingling",
    });
    expect(targeted).toMatchObject({ value: "mango", reason: "TARGETING_MATCH", variant: "chago" });
    expect(targeted.flagMetadata).toEqual({
      shop: "omu&co",
      featureVersion: 4,
      featureType: "STRING",
    });

    const disabled = await t.client.getStringDetails("always_wonder", "keep silent", {
      targetingKey: "lingling",
    });
    expect(disabled).toMatchObject({
      value: "keep silent",
      reason: "DISABLED",
      variant: "ormkorn",
    });
  });

  it("sends session as session, and a date-time as UTC to the second, for a server-evaluated key", async () => {
    const header = "session=s1,signedUp=2026-11-17T02%3A47%3A28Z,userkey=lingling";
    const t = setup({
      "": [feature("kwong_pastry", "plain")],
      [header]: [feature("kwong_pastry", "mango", 2, { v: "chago" })],
    });
    await t.start();

    const details = await t.client.getStringDetails("kwong_pastry", "plain", {
      targetingKey: "lingling",
      session: "s1",
      signedUp: new Date("2026-11-17T02:47:28.456Z"),
    });

    expect(details).toMatchObject({ value: "mango", reason: "TARGETING_MATCH", variant: "chago" });
  });
});

// featurehub-protocol.yaml providers.environment_variables, source_selection and local_evaluation_rule, and
// OpenFeature tracking as FeatureHub named usage
describe("FeatureHubProvider configuration and tracking", () => {
  const saved = { ...process.env };

  afterEach(async () => {
    process.env = { ...saved };
    await OpenFeature.clearProviders();
  });

  // never connects anywhere
  const offline = (config: EdgeFeatureHubConfig) => {
    config.edgeServiceProvider((repo) => new ScriptedEdge(repo, {}));
    return config;
  };

  const clearEnvironment = () => {
    delete process.env["FEATUREHUB_EDGE_URL"];
    delete process.env["FEATUREHUB_CLIENT_API_KEY"];
    delete process.env["FEATUREHUB_SERVER_API_KEY"];
  };

  it("takes the host and API key from the environment when they are not given in code", async () => {
    clearEnvironment();
    process.env["FEATUREHUB_EDGE_URL"] = " http://edge.example.com ";
    process.env["FEATUREHUB_CLIENT_API_KEY"] = "";
    process.env["FEATUREHUB_SERVER_API_KEY"] = "default/env-ling/kwong";

    let seen: { host?: string | undefined; apiKey?: string | undefined } = {};
    const provider = new FeatureHubProvider({
      waitForReadyMs: 50,
      configFactory: (options) => {
        seen = { host: options.host, apiKey: options.apiKey };
        return offline(new EdgeFeatureHubConfig(options.host, options.apiKey));
      },
    });
    // the offline edge sends no features, so initialisation times out
    await provider.initialize().catch(() => {});
    await provider.onClose();

    // an empty variable counts as not set, so the server key is used
    expect(seen).toEqual({ host: "http://edge.example.com", apiKey: "default/env-ling/kwong" });
  });

  it("lets code win over the environment, setting by setting", async () => {
    clearEnvironment();
    process.env["FEATUREHUB_EDGE_URL"] = "http://edge.example.com";
    process.env["FEATUREHUB_CLIENT_API_KEY"] = "default/env-ling/orm*key";

    let seen: { host?: string | undefined; apiKey?: string | undefined } = {};
    const provider = new FeatureHubProvider({
      apiKey: "default/env-ling/kornaphat",
      waitForReadyMs: 50,
      configFactory: (options) => {
        seen = { host: options.host, apiKey: options.apiKey };
        return offline(new EdgeFeatureHubConfig(options.host, options.apiKey));
      },
    });
    await provider.initialize().catch(() => {});
    await provider.onClose();

    expect(seen).toEqual({ host: "http://edge.example.com", apiKey: "default/env-ling/kornaphat" });
  });

  it("refuses only one of host and API key, and nothing at all without a configFactory", () => {
    clearEnvironment();

    expect(() => new FeatureHubProvider({ host: "http://edge.example.com" })).toThrow(/both/);
    expect(() => new FeatureHubProvider({})).toThrow(/configFactory/);
  });

  it("keeps the config's own mode when no transport option is given (the node SDK's, from the environment)", async () => {
    let config: EdgeFeatureHubConfig | undefined;
    const factory = (restActive: boolean) => (options: { host?: string; apiKey?: string }) => {
      config = new EdgeFeatureHubConfig(options.host, options.apiKey);
      if (restActive) config.restActive(30000);
      config.edgeServiceProvider((repo) => new ScriptedEdge(repo, { "": [feature("a", "b")] }));
      return config;
    };

    await new FeatureHubProvider({
      host: "http://localhost:8085",
      apiKey: "default/env-ling/lingorm",
      configFactory: factory(true),
    }).initialize();
    expect(config!.edgeType).toBe(EdgeType.REST_ACTIVE);

    await new FeatureHubProvider({
      host: "http://localhost:8085",
      apiKey: "default/env-ling/lingorm",
      transport: "streaming",
      configFactory: factory(true),
    }).initialize();
    expect(config!.edgeType).toBe(EdgeType.STREAMING);
  });

  it("runs from stores alone, evaluating each context locally", async () => {
    clearEnvironment();
    const strategies = [
      {
        id: "chago",
        value: "mango",
        attributes: [
          { conditional: "EQUALS", fieldName: "country", type: "STRING", values: ["nz"] },
        ],
      },
    ] as unknown as FeatureRolloutStrategy[];

    await OpenFeature.setProviderAndWait(
      "stores-only",
      new FeatureHubProvider({
        configFactory: () => {
          const config = new EdgeFeatureHubConfig();
          // as a feature store would load them
          config
            .repository()
            .notify(
              SSEResultState.Features,
              [{ ...feature("kwong_pastry", "plain"), strategies } as FeatureState],
              "local-yaml-store",
            );
          return config;
        },
      }),
    );
    const client = OpenFeature.getClient("stores-only");

    expect(
      await client.getStringDetails("kwong_pastry", "x", { targetingKey: "ling", country: "nz" }),
    ).toMatchObject({ value: "mango", reason: "TARGETING_MATCH", variant: "chago" });
    // a context of its own each time: nothing of the last one is left over
    expect(await client.getStringValue("kwong_pastry", "x", { targetingKey: "orm" })).toBe("plain");
  });

  it("records a tracked event as a FeatureHub named usage event", async () => {
    const events: UsageEvent[] = [];
    class Collector extends DefaultUsagePlugin {
      override canSendAsync = false;
      send(event: UsageEvent): void {
        events.push(event);
      }
    }

    const t = setup({ "": [feature("kwong_pastry", "omu&co")] });
    const config = { current: undefined as EdgeFeatureHubConfig | undefined };
    await OpenFeature.setProviderAndWait(
      t.domain,
      new FeatureHubProvider({
        host: "http://localhost:8085",
        apiKey: "default/env-ling/lingorm*client",
        configFactory: (options) => {
          config.current = new EdgeFeatureHubConfig(options.host, options.apiKey);
          config.current.edgeServiceProvider((repo) => new ScriptedEdge(repo, {}));
          config.current
            .repository()
            .notify(SSEResultState.Features, [feature("kwong_pastry", "omu&co")], "test");
          config.current.addUsagePlugin(new Collector());
          return config.current;
        },
      }),
    );

    t.client.track(
      "todo-add",
      { targetingKey: "lingling", plan: "always wonder" },
      { gaValue: "10" },
    );
    await tick();

    const named = events.find((e) => (e as { eventName?: string }).eventName === "todo-add");
    expect(named).toBeDefined();
    expect(named!.userKey).toBe("lingling");
    expect(named!.collectUsageRecord()).toMatchObject({ gaValue: "10", plan: "always wonder" });
  });

  // openfeature-resolution.yaml tracking.test_vectors
  describe("tracking", () => {
    class Collector extends DefaultUsagePlugin {
      override canSendAsync = false;
      readonly events: UsageEvent[] = [];
      send(event: UsageEvent): void {
        events.push(event);
        this.events.push(event);
      }
    }
    let events: UsageEvent[] = [];
    const named = (name: string) =>
      events.filter((e) => (e as { eventName?: string }).eventName === name);

    async function tracking(apiKey: string, answers: Record<string, Answer>) {
      events = [];
      const edges: ScriptedEdge[] = [];
      const domain = `tracking-${++domainCount}`;
      await OpenFeature.setProviderAndWait(
        domain,
        new FeatureHubProvider({
          host: "http://localhost:8085",
          apiKey,
          configFactory: (options) => {
            const config = new EdgeFeatureHubConfig(options.host, options.apiKey);
            config.edgeServiceProvider((repo) => {
              const edge = new ScriptedEdge(repo, answers);
              edges.push(edge);
              return edge;
            });
            config
              .repository()
              .notify(SSEResultState.Features, [feature("kwong_pastry", "omu&co")], "test");
            config.addUsagePlugin(new Collector());
            return config;
          },
        }),
      );
      return { client: OpenFeature.getClient(domain), edges };
    }

    it("uses the session as the user key when there is no targetingKey", async () => {
      const { client } = await tracking("default/env-ling/lingorm*client", {});

      client.track("todo-add", { session: "s1", Country: "NZ" }, {});
      await tick();

      const [event] = named("todo-add");
      expect(event!.userKey).toBe("s1");
      expect(event!.collectUsageRecord()).toMatchObject({ session: "s1", country: "NZ" });
    });

    it("records nothing, and raises nothing, for a context it cannot map", async () => {
      const { client } = await tracking("default/env-ling/lingorm*client", {});

      expect(() =>
        client.track("kwong-pastry", { targetingKey: "orm", shop: { nested: true } } as never, {}),
      ).not.toThrow();
      await tick();

      expect(named("kwong-pastry")).toEqual([]);
    });

    it("leaves a server-evaluated key's shared context alone, and fetches nothing", async () => {
      const { client, edges } = await tracking("default/env-ling/lingorm", {
        "": [feature("kwong_pastry", "omu&co")],
        "userkey=chago": [feature("kwong_pastry", "mango")],
      });
      expect(await client.getStringValue("kwong_pastry", "x", { targetingKey: "chago" })).toBe(
        "mango",
      );
      const requests = edges.flatMap((e) => e.headers).length;

      client.track("omu-co", { targetingKey: "kornaphat" }, {});
      await tick();

      expect(named("omu-co")[0]!.userKey).toBe("kornaphat");
      expect(edges.flatMap((e) => e.headers).length).toBe(requests);
      // the shared context is still chago's: no new context change for the next resolution
      expect(await client.getStringValue("kwong_pastry", "x", { targetingKey: "chago" })).toBe(
        "mango",
      );
      expect(edges.flatMap((e) => e.headers).length).toBe(requests);
    });

    it("records nothing before initialisation", () => {
      const provider = new FeatureHubProvider({
        host: "http://localhost:8085",
        apiKey: "default/env-ling/lingorm*client",
      });

      expect(() => provider.track("always-wonder", { targetingKey: "orm" }, {})).not.toThrow();
    });
  });
});

// featurehub-protocol.yaml providers.initialisation.after_a_timeout
describe("passive polling whose first request failed", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await OpenFeature.clearProviders();
  });

  it.each(["default/env-ling/cli*ent", "default/env-ling/server"])(
    "asks again when a flag is read, and becomes ready (%s)",
    async (apiKey) => {
      let up = false;
      let requests = 0;
      vi.stubGlobal("fetch", async () => {
        requests++;
        if (!up) return new Response("", { status: 503 });
        const features = [
          { id: "1", key: "kwong_pastry", version: 1, type: "STRING", value: "durian", l: false },
        ];
        return new Response(JSON.stringify([{ id: "env-ling", features }]));
      });
      const provider = new FeatureHubProvider({
        host: "http://localhost:8085",
        apiKey,
        cacheTimeToLiveMs: 5000,
        waitForReadyMs: 20,
      });
      const now = vi.spyOn(Date, "now");
      const domain = `passive-${apiKey}`;
      const client = OpenFeature.getClient(domain);
      try {
        await expect(OpenFeature.setProviderAndWait(domain, provider)).rejects.toThrow();
        up = true;
        const failed = requests;
        await client.getStringValue("kwong_pastry", "chago");
        expect(requests).toBe(failed); // not before the interval has passed

        const later = Date.now() + 6000;
        now.mockImplementation(() => later);
        expect(await client.getStringValue("kwong_pastry", "chago")).toBe("chago");
        await vi.waitFor(() => expect(client.providerStatus).toBe(ProviderStatus.READY));
        expect(requests).toBe(failed + 1);
        expect(await client.getStringValue("kwong_pastry", "chago")).toBe("durian");
      } finally {
        now.mockRestore();
      }
    },
  );
});

// featurehub-protocol.yaml polling_transport.passive_polling.awaiting_features
describe("a resolution waiting for the features of the user's new plan", () => {
  const free = { targetingKey: "ling", plan: "free" };
  const paid = { targetingKey: "ling", plan: "paid" };
  let answer: () => Response;
  let requests = 0;
  const features = (value: string) => () =>
    new Response(
      JSON.stringify([
        {
          id: "env-ling",
          features: [{ id: "1", key: "kwong_pastry", version: 1, type: "STRING", value, l: false }],
        },
      ]),
    );

  const start = async (options: object) => {
    requests = 0;
    answer = features("mango");
    vi.stubGlobal("fetch", async () => {
      requests++;
      return answer();
    });
    setTestPolling(true);
    const provider = new FeatureHubProvider({
      host: "http://localhost:8085",
      apiKey: "default/env-ling/server",
      ...options,
    });
    await provider.initialize(free);
    const read = (context: object) =>
      provider.resolveStringEvaluation("kwong_pastry", "chago", context as never, console);
    expect((await read(free)).value).toBe("mango");
    answer = () => new Response("", { status: 503 });
    return { provider, read };
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    setTestPolling(false);
  });

  it("asks again, at most once an interval, when passive polling fails", async () => {
    const { provider, read } = await start({ cacheTimeToLiveMs: 1200, waitForReadyMs: 8000 });
    const before = requests;
    const waiting = read(paid);
    await new Promise((r) => setTimeout(r, 1100));
    expect(requests).toBe(before + 1);
    answer = features("durian");
    expect(await waiting).toMatchObject({ value: "durian" });
    expect(requests).toBe(before + 2);
    await provider.onClose();
  });

  it.each([
    ["passive", { cacheTimeToLiveMs: 0 }],
    ["active", { transport: "polling" as const, pollIntervalMs: 0 }],
  ])(
    "ends once the only request has failed, with an interval of 0 (%s)",
    async (_name, options) => {
      const { provider, read } = await start({ ...options, waitForReadyMs: 5000 });
      const started = Date.now();
      for (let i = 0; i < 2; i++) {
        expect(await read(paid)).toMatchObject({
          value: "chago",
          errorCode: ErrorCode.PROVIDER_NOT_READY,
        });
      }
      expect(Date.now() - started).toBeLessThan(1000);
      // going back to the plan whose features are held makes the request again
      answer = features("mango again");
      expect((await read(free)).value).toMatch(/mango/);
      await provider.onClose();
    },
  );

  it("ends when the provider is closed", async () => {
    const { provider, read } = await start({ cacheTimeToLiveMs: 5000, waitForReadyMs: 5000 });
    const started = Date.now();
    const waiting = read(paid);
    await new Promise((r) => setTimeout(r, 50));
    await provider.onClose();
    expect(await waiting).toMatchObject({ errorCode: ErrorCode.PROVIDER_NOT_READY });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  // featurehub-protocol.yaml polling_transport.interval.zero_polls_once: nothing asks again
  it.each([
    ["server", "passive", { cacheTimeToLiveMs: 0 }],
    ["server", "active", { transport: "polling" as const, pollIntervalMs: 0 }],
    ["client*key", "passive", { cacheTimeToLiveMs: 0 }],
    ["client*key", "active", { transport: "polling" as const, pollIntervalMs: 0 }],
  ])(
    "fails to initialise once the only request has failed, with an interval of 0 (%s, %s)",
    async (key, _mode, options) => {
      vi.stubGlobal("fetch", async () => new Response("", { status: 503 }));
      setTestPolling(true);
      const provider = new FeatureHubProvider({
        host: "http://localhost:8085",
        apiKey: `default/env-ling/${key}`,
        waitForReadyMs: 3000,
        ...options,
      });
      const started = Date.now();
      await expect(provider.initialize(free)).rejects.toThrow("only request");
      expect(Date.now() - started).toBeLessThan(1000);
      await provider.onClose();
    },
  );

  it("asks once more when initialised again, if only a store has brought features", async () => {
    let requests = 0;
    let status = 503;
    vi.stubGlobal("fetch", async () => {
      requests++;
      return status === 200
        ? new Response(JSON.stringify([{ id: "e", features: [feature("kwong_pastry", "mango")] }]))
        : new Response("", { status });
    });
    setTestPolling(true);
    const stored = { ...feature("kwong_pastry", "stored"), version: 0 };
    const provider = new FeatureHubProvider({
      host: "http://localhost:8085",
      apiKey: "default/env-ling/client*key",
      waitForReadyMs: 1000,
      cacheTimeToLiveMs: 0,
      configFactory: ({ host, apiKey }) => {
        const config = new EdgeFeatureHubConfig(host!, apiKey!);
        const repository = config.repository() as InternalFeatureRepository;
        repository.notify(SSEResultState.Features, [stored], "chago-store");
        return config;
      },
    });
    const value = () => provider.resolveStringEvaluation("kwong_pastry", "none", free, console);
    await provider.initialize(free);
    await vi.waitFor(() => expect(requests).toBe(1));
    await new Promise((r) => setTimeout(r, 20));
    expect((await value()).value).toBe("stored");

    status = 200;
    await provider.initialize(free);
    await vi.waitFor(async () => expect((await value()).value).toBe("mango"));
    await provider.initialize(free);
    await new Promise((r) => setTimeout(r, 20));
    expect(requests).toBe(2);
    await provider.onClose();
  });

  it("can wait without a time limit", async () => {
    const { provider, read } = await start({ cacheTimeToLiveMs: 600, waitForReadyMs: Infinity });
    const waiting = read(paid);
    setTimeout(() => (answer = features("durian")), 200);
    expect(await waiting).toMatchObject({ value: "durian" });
    await provider.onClose();
  });
});

// featurehub-protocol.yaml single_context.one_user
describe("a server-evaluated key is for one user", () => {
  const plan = (value: string, user?: string) => ({
    plan: value,
    ...(user === undefined ? {} : { targetingKey: user }),
  });
  const answers = {
    "": [feature("kwong_pastry", "for nobody yet")],
    "plan=free,userkey=orm": [feature("kwong_pastry", "for orm")],
    "plan=free,userkey=ling": [feature("kwong_pastry", "for free")],
    "plan=paid,userkey=ling": [feature("kwong_pastry", "for paid")],
    "plan=free": [feature("kwong_pastry", "for anonymous")],
  };

  afterEach(async () => {
    await OpenFeature.clearProviders();
  });

  it("refuses another user, and affects nothing else", async () => {
    const t = setup(answers);
    await t.start();
    const read = (value: string, user?: string) =>
      t.client.getStringDetails("kwong_pastry", "tofu", plan(value, user));

    // the first resolution says who the user is
    expect(await read("free", "ling")).toMatchObject({ value: "for free" });
    for (const other of ["orm", undefined]) {
      const refused = await read("free", other);
      expect(refused).toMatchObject({ value: "tofu", errorCode: ErrorCode.INVALID_CONTEXT });
      expect(refused.errorMessage).toMatch(/create a new one/);
      expect(refused.errorMessage).not.toMatch(/ling|orm/);
    }
    expect(await read("free", "ling")).toMatchObject({ value: "for free" });
    expect(await read("paid", "ling")).toMatchObject({ value: "for paid" });
    expect(t.requests()).toEqual(["", "plan=free,userkey=ling", "plan=paid,userkey=ling"]);
    expect(t.client.providerStatus).toBe(ProviderStatus.READY);
  });

  it("refuses a sign-in after an anonymous first resolution", async () => {
    const t = setup(answers);
    await t.start();
    const read = (user?: string) =>
      t.client.getStringDetails("kwong_pastry", "tofu", plan("free", user));
    expect(await read()).toMatchObject({ value: "for anonymous" });
    expect(await read("ling")).toMatchObject({ errorCode: ErrorCode.INVALID_CONTEXT });
  });

  it("takes the user of a resolution that fails, as its features have not come", async () => {
    const never = { features: [], after: new Promise<void>(() => {}) };
    const t = setup({ ...answers, "": never, "plan=free": never }, 50);
    await expect(t.start()).rejects.toThrow("did not become ready");
    const read = (user?: string) =>
      t.client.getStringDetails("kwong_pastry", "tofu", plan("free", user));
    expect(await read()).toMatchObject({ errorCode: ErrorCode.PROVIDER_NOT_READY });
    t.repo().notify(SSEResultState.Features, [feature("kwong_pastry", "for anonymous")], "test");
    expect(await read("ling")).toMatchObject({ errorCode: ErrorCode.INVALID_CONTEXT });
    expect(await read()).toMatchObject({ value: "for anonymous" });
  });

  it("refuses another user than the one it was initialised with", async () => {
    const t = setup(answers);
    await t.provider.initialize(plan("free", "ling"));
    await expect(
      t.provider.resolveStringEvaluation("kwong_pastry", "tofu", plan("free", "orm"), console),
    ).resolves.toMatchObject({ errorCode: ErrorCode.INVALID_CONTEXT });
    await t.provider.onClose();
  });

  // featurehub-protocol.yaml conformance another-user-after-restart
  it.each([
    ["another user", "orm"],
    ["a sign-out", undefined],
  ])("is still for the same user after a restart, refusing %s", async (_, other) => {
    const t = setup(answers);
    const read = (value: string, user?: string) =>
      t.provider.resolveStringEvaluation("kwong_pastry", "tofu", plan(value, user), console);
    const refused = { value: "tofu", errorCode: ErrorCode.INVALID_CONTEXT };

    // the first resolution says who the user is
    await t.provider.initialize({});
    expect(await read("free", "ling")).toMatchObject({ value: "for free" });
    await t.provider.onClose();

    const before = t.requests();
    expect(await read("free", other)).toMatchObject(refused);
    const restarted = t.provider.initialize(plan("free", other));
    await expect(restarted).rejects.toMatchObject({ code: ErrorCode.INVALID_CONTEXT });
    await expect(restarted).rejects.toThrow(/create a new one/);
    await expect(restarted).rejects.not.toThrow(/ling|orm/);
    expect(t.requests()).toEqual(before); // no other connection was made

    await t.provider.initialize(plan("paid", "ling"));
    expect(await read("paid", "ling")).toMatchObject({ value: "for paid" });
    expect(await read("free", other)).toMatchObject(refused);
    expect(await read("free", "ling")).toMatchObject({ value: "for free" });
    expect(t.requests()).toEqual(["plan=paid,userkey=ling", "plan=free,userkey=ling"]);
    await t.provider.onClose();
  });

  it("is still an anonymous user's after a restart", async () => {
    const t = setup(answers);
    const read = (user?: string) =>
      t.provider.resolveStringEvaluation("kwong_pastry", "tofu", plan("free", user), console);
    await t.provider.initialize({});
    expect(await read()).toMatchObject({ value: "for anonymous" });
    await t.provider.onClose();

    await t.provider.initialize({});
    expect(await read("ling")).toMatchObject({ errorCode: ErrorCode.INVALID_CONTEXT });
    expect(await read()).toMatchObject({ value: "for anonymous" });
    await t.provider.onClose();
  });

  it("is still for the user a resolution named, when initialised again after failing", async () => {
    const t = setup({ ...answers, "": { features: [], after: new Promise(() => {}) } }, 50);
    const starting = t.provider.initialize({});
    await t.provider.resolveStringEvaluation("kwong_pastry", "tofu", plan("free", "ling"), console);
    await expect(starting).rejects.toThrow("did not become ready");
    const before = [...t.requests()];

    await expect(t.provider.initialize({})).rejects.toThrow(/create a new one/);
    expect(t.requests()).toEqual(before);

    await t.provider.initialize(plan("free", "ling"));
    await expect(
      t.provider.resolveStringEvaluation("kwong_pastry", "tofu", plan("free", "ling"), console),
    ).resolves.toMatchObject({ value: "for free" });
    await t.provider.onClose();
  });

  it("has no user yet after a restart if no resolution has said", async () => {
    const t = setup(answers);
    await t.provider.initialize({});
    await t.provider.onClose();
    await t.provider.initialize({});
    await expect(
      t.provider.resolveStringEvaluation("kwong_pastry", "tofu", plan("free", "ling"), console),
    ).resolves.toMatchObject({ value: "for free" });
    await t.provider.onClose();
  });
});

// featurehub-protocol.yaml conformance user-known-before-initialisation, already-running
describe("a server-evaluated key whose user is known before the provider is initialised", () => {
  const ling = (plan: string) => ({ targetingKey: "ling", plan });
  const orm = { targetingKey: "orm", plan: "free" };
  const FREE = "plan=free,userkey=ling";
  const PAID = "plan=paid,userkey=ling";
  const REFUSED = { value: "tofu", errorCode: ErrorCode.INVALID_CONTEXT };

  /** the application has built the config's context itself */
  async function given(user = "ling", waitForReadyMs = 200) {
    const requests: string[] = [];
    const silent = new Set<string>();
    const config = new EdgeFeatureHubConfig("http://localhost:8085", "default/env-ling/lingorm");
    config.edgeServiceProvider((repo) => ({
      contextChange: async (header) => {
        requests.push(header);
        if (silent.has(header)) return;
        repo.notify(SSEResultState.Features, [feature("kwong_pastry", `for ${header}`)], "test");
      },
      clientEvaluated: () => false,
      requiresReplacementOnHeaderChange: () => false,
      close: () => {},
      poll: async () => {},
    }));
    await config.newContext().userKey(user).attributeValue("plan", "free").build();
    const provider = new FeatureHubProvider({
      host: "http://localhost:8085",
      apiKey: "default/env-ling/lingorm",
      waitForReadyMs,
      configFactory: () => config,
    });
    const read = (context: object) =>
      provider.resolveStringEvaluation("kwong_pastry", "tofu", context as never, console);
    return { config, provider, requests, silent, read };
  }

  it("is initialised for that user when given no user key", async () => {
    const { provider, requests, read } = await given();
    await provider.initialize({});
    expect(await read(orm)).toMatchObject(REFUSED);
    expect(await read({ plan: "free" })).toMatchObject(REFUSED);
    expect(await read(ling("free"))).toMatchObject({ value: `for ${FREE}` });
    expect(await read(ling("paid"))).toMatchObject({ value: `for ${PAID}` });
    expect(new Set(requests)).toEqual(new Set([FREE, PAID])); // never an empty context
    await provider.onClose();
  });

  it("fails for another user, with no request, and stays its user's", async () => {
    const { provider, requests, read } = await given();
    const starting = provider.initialize(orm);
    await expect(starting).rejects.toMatchObject({ code: ErrorCode.INVALID_CONTEXT });
    await expect(starting).rejects.not.toThrow(/ling|orm/);
    expect(await read(orm)).toMatchObject(REFUSED);
    await expect(provider.initialize(orm)).rejects.toMatchObject({
      code: ErrorCode.INVALID_CONTEXT,
    });
    expect(requests).toEqual([FREE]);

    await provider.initialize(ling("free"));
    expect(await read(ling("free"))).toMatchObject({ value: `for ${FREE}` });
    expect(await read(orm)).toMatchObject(REFUSED);
    await provider.onClose();
  });

  it("closes the config it was given, though it was refused", async () => {
    const { config, provider } = await given();
    await expect(provider.initialize(orm)).rejects.toThrow();
    await provider.onClose();
    expect(config.closed).toBe(true);
  });

  it("is an anonymous user's, if that is who it was built for", async () => {
    const { provider, requests, read } = await given("");
    await provider.initialize({});
    expect(await read(ling("free"))).toMatchObject(REFUSED);
    expect(await read({ plan: "free" })).toMatchObject({ value: "for plan=free" });
    expect(new Set(requests)).toEqual(new Set(["plan=free"]));
    await provider.onClose();
  });

  it("uses an anonymous user's new attributes, and keeps those it was built with if given none", async () => {
    const changed = await given("");
    await changed.provider.initialize({ plan: "paid" });
    expect(await changed.read({ plan: "paid" })).toMatchObject({ value: "for plan=paid" });
    expect(await changed.read(ling("paid"))).toMatchObject(REFUSED);
    expect(changed.requests).toEqual(["plan=free", "plan=paid"]);
    await changed.provider.onClose();

    const kept = await given("");
    await kept.provider.initialize(undefined);
    expect(await kept.read({ plan: "free" })).toMatchObject({ value: "for plan=free" });
    expect(new Set(kept.requests)).toEqual(new Set(["plan=free"]));
    await kept.provider.onClose();
  });

  it("does not take the features held for the user's plan to be another plan's", async () => {
    const { provider, silent, read } = await given("ling", 50);
    silent.add(PAID);
    await expect(provider.initialize(ling("paid"))).rejects.toThrow("did not become ready");
    expect(await read(ling("paid"))).toMatchObject({
      value: "tofu",
      errorCode: ErrorCode.PROVIDER_NOT_READY,
    });
    await provider.onClose();
  });

  it("stays the same user's, with no request, when initialised while it is running", async () => {
    const { config, provider, requests, read } = await given();
    await provider.initialize(ling("free"));
    const before = [...requests];

    await provider.initialize({}); // a second OpenFeature domain, say
    await expect(provider.initialize(orm)).rejects.toMatchObject({
      code: ErrorCode.INVALID_CONTEXT,
    });
    expect(config.closed).toBe(false);
    expect(await read(ling("free"))).toMatchObject({ value: `for ${FREE}` });
    expect(await read(orm)).toMatchObject(REFUSED);
    expect(requests).toEqual(before);
    await provider.onClose();
  });

  it("asks for the user's new plan when a flag is read, not when initialised while it is running", async () => {
    const { provider, requests, read } = await given();
    await provider.initialize(ling("free"));
    const before = [...requests];
    await provider.initialize(ling("paid"));
    expect(requests).toEqual(before);
    expect(await read(ling("paid"))).toMatchObject({ value: `for ${PAID}` });
    expect(requests).toEqual([...before, PAID]);
    await provider.onClose();
  });

  it.each<[string, (config: EdgeFeatureHubConfig) => void]>([
    ["its connection has been closed", (config) => config.closeEdge()],
    [
      "its updates have stopped for good",
      (config) => config.repository().notify(SSEResultState.Failure, null, "test"),
    ],
  ])("is still running when %s", async (_name, end) => {
    const { config, provider, requests, read } = await given();
    await provider.initialize(ling("free"));
    end(config);
    const before = [...requests];

    await provider.initialize({});
    await expect(provider.initialize(orm)).rejects.toMatchObject({
      code: ErrorCode.INVALID_CONTEXT,
    });
    expect(config.closed).toBe(false);
    expect(await read(ling("free"))).toMatchObject({ value: `for ${FREE}` });
    expect(requests).toEqual(before);
    await provider.onClose();
  });

  it("takes the user given while it is running, if nobody was known", async () => {
    const t = setup({ "": [feature("kwong_pastry", "for nobody yet")], [FREE]: [] });
    await t.provider.initialize({});
    await t.provider.initialize({});
    await t.provider.initialize(ling("free"));
    expect(t.requests()).toEqual([""]);
    const read = (context: object) =>
      t.provider.resolveStringEvaluation("kwong_pastry", "tofu", context as never, console);
    expect(await read(orm)).toMatchObject(REFUSED);
    await t.provider.onClose();
  });
});

describe("a provider initialised again while it is running", () => {
  it.each([
    ["default/env-ling/lingorm", false],
    ["default/env-ling/ling*orm", false],
    ["default/env-ling/lingorm", true], // its features came after its first initialisation had timed out
    ["default/env-ling/ling*orm", true],
  ])("keeps its connection and asks for nothing (%s, late: %s)", async (apiKey, late) => {
    const configs: EdgeFeatureHubConfig[] = [];
    const requests: string[] = [];
    const answer = () =>
      configs[0]!
        .repository()
        .notify(SSEResultState.Features, [feature("kwong_pastry", "char-siu")], "test");
    const request = async (what: string) => {
      requests.push(what);
      if (!late) answer();
    };
    const provider = new FeatureHubProvider({
      host: "http://localhost:8085",
      apiKey,
      waitForReadyMs: 50,
      configFactory: () => {
        const config = new EdgeFeatureHubConfig("http://localhost:8085", apiKey);
        config.edgeServiceProvider(() => ({
          contextChange: request,
          clientEvaluated: () => apiKey.includes("*"),
          requiresReplacementOnHeaderChange: () => false,
          close: () => {},
          poll: () => request("poll"),
        }));
        configs.push(config);
        return config;
      },
    });
    const ling = { targetingKey: "ling", plan: "free" };
    const starting = provider.initialize(ling);
    if (late) {
      await expect(starting).rejects.toThrow("did not become ready");
      answer();
    }
    await starting.catch(() => {});
    const before = [...requests];

    await provider.initialize({});
    await provider.initialize(ling);
    expect(configs.length).toBe(1);
    expect(configs[0]!.closed).toBe(false);
    expect(requests).toEqual(before);
    expect(
      await provider.resolveStringEvaluation("kwong_pastry", "tofu", ling, console),
    ).toMatchObject({ value: "char-siu" });
    await provider.onClose();
  });
});

// featurehub-protocol.yaml providers.initialisation.first_request
describe("the first request with a server-evaluated key", () => {
  const lings = { targetingKey: "ling", plan: "free" };
  const provider = (options: object) =>
    new FeatureHubProvider({
      host: "http://localhost:8085",
      apiKey: "default/env-ling/server",
      waitForReadyMs: 2000,
      ...options,
    });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["passive", { cacheTimeToLiveMs: 60000 }],
    ["passive, once", { cacheTimeToLiveMs: 0 }],
    ["active", { pollIntervalMs: 60000 }],
    ["active, once", { pollIntervalMs: 0 }],
  ])("is the only one, and has the user's context (%s)", async (_mode, options) => {
    const sent: Array<string | null> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push(new Headers(init.headers).get("x-featurehub"));
      expect(url).not.toContain("contextSha=0&");
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify([{ id: "env-ling", features: [] }]));
    });
    const p = provider(options);
    await p.initialize(lings);
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toEqual(["plan=free,userkey=ling"]);
    await p.onClose();
  });

  it("is not made by a flag read before initialisation", async () => {
    const sent: Array<string | null> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(new Headers(init.headers).get("x-featurehub"));
      return new Response(JSON.stringify([{ id: "env-ling", features: [] }]));
    });
    const p = provider({ cacheTimeToLiveMs: 60000 });
    expect(await p.resolveStringEvaluation("tofu", "juad", lings, console)).toMatchObject({
      value: "juad",
      errorCode: ErrorCode.PROVIDER_NOT_READY,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(sent).toEqual([]);
    await p.initialize(lings);
    expect(sent).toEqual(["plan=free,userkey=ling"]);
    await p.onClose();
  });

  it("is the only stream", async () => {
    const opened: string[] = [];
    const original = FeatureHubEventSourceClient.eventSourceProvider;
    FeatureHubEventSourceClient.eventSourceProvider = (url) => {
      opened.push(url);
      return {
        addEventListener: (name: string, listener: (e: unknown) => void) => {
          if (name === "features") setTimeout(() => listener({ data: "[]", lastEventId: "" }), 20);
        },
        close: () => {},
      } as never;
    };
    try {
      const p = provider({ transport: "streaming" });
      await p.initialize(lings);
      expect(opened).toHaveLength(1);
      expect(opened[0]).not.toContain("contextSha=0&");
      await p.onClose();
    } finally {
      FeatureHubEventSourceClient.eventSourceProvider = original;
    }
  });

  it("is not made with an invalid configuration, which fails initialisation", async () => {
    const p = provider({
      configFactory: () => {
        const config = new EdgeFeatureHubConfig("http://localhost:8085", "default/env-ling/server");
        config.edgeServiceProvider(() => {
          throw new Error("fwend is missing");
        });
        return config;
      },
    });
    await expect(p.initialize(lings)).rejects.toThrow("fwend is missing");
    await p.onClose();
  });
});
