import {
  ClientProviderEvents,
  ErrorCode,
  OpenFeature,
  ProviderEvents,
  ProviderStatus,
} from "@openfeature/web-sdk";
import {
  EdgeFeatureHubConfig,
  type EdgeService,
  FeatureHubEventSourceClient,
  type FeatureRolloutStrategy,
  type FeatureState,
  type FeatureValueInterceptor,
  FeatureValueType,
  type InternalFeatureRepository,
  Readyness,
  SSEResultState,
} from "featurehub-javascript-client-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FeatureHubWebProvider } from "../provider";

// The provider against the real OpenFeature web SDK and the real FeatureHub SDK, with an edge service whose
// first poll answers from a script (featurehub-protocol.yaml repository, providers.events).

class ScriptedEdge implements EdgeService {
  constructor(
    private readonly repo: InternalFeatureRepository,
    private readonly answer: Array<FeatureState> | "fail",
  ) {}

  contextChange(): Promise<void> {
    return Promise.resolve();
  }

  clientEvaluated(): boolean {
    return true;
  }

  requiresReplacementOnHeaderChange(): boolean {
    return false;
  }

  close(): void {}

  poll(): Promise<void> {
    if (this.answer === "fail") {
      this.repo.notify(SSEResultState.Failure, null, "test");
    } else {
      this.repo.notify(SSEResultState.Features, this.answer, "test");
    }
    return Promise.resolve();
  }
}

const feature = (value: string): FeatureState =>
  ({
    id: "kwong-pastry-id",
    key: "kwong_pastry",
    version: 1,
    type: FeatureValueType.String,
    value,
    l: false,
  }) as FeatureState;

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

let domainCount = 0;

function setup(answer: Array<FeatureState> | "fail", overrides?: Record<string, string>) {
  const domain = `omu-co-${++domainCount}`;
  let config: EdgeFeatureHubConfig | undefined;

  const provider = new FeatureHubWebProvider({
    host: "http://localhost:8085",
    apiKey: "default/env-ling/kornaphat*sirilak",
    waitForReadyMs: 1000,
    configFactory: (options) => {
      config = new EdgeFeatureHubConfig(options.host, options.apiKey);
      config.edgeServiceProvider((repo) => new ScriptedEdge(repo, answer));
      if (overrides) {
        // as a local override would: values as strings
        const interceptor: FeatureValueInterceptor = {
          matched: (key) => (key in overrides ? [true, overrides[key]] : [false, undefined]),
        };
        config.addValueInterceptor(interceptor);
      }
      return config;
    },
  });

  const client = OpenFeature.getClient(domain);
  const events: string[] = [];
  for (const event of [ProviderEvents.Ready, ProviderEvents.Stale, ProviderEvents.Error]) {
    client.addHandler(event, () => events.push(event));
  }

  return {
    client,
    events,
    repo: () => config!.repository(),
    config: () => config,
    start: () => OpenFeature.setProviderAndWait(domain, provider),
  };
}

describe("FeatureHubWebProvider against the FeatureHub SDK's protocol behaviour", () => {
  afterEach(async () => {
    await OpenFeature.clearProviders();
  });

  it("goes STALE once when the connection fails after features, still resolving the last ones", async () => {
    const t = setup([feature("omu&co")]);
    await t.start();

    t.repo().notify(SSEResultState.Failure, null, "test");
    await tick();

    expect(t.events).toEqual([ProviderEvents.Ready, ProviderEvents.Stale]);
    expect(t.client.providerStatus).toBe(ProviderStatus.STALE);
    const details = t.client.getStringDetails("kwong_pastry", "chago");
    expect(details.value).toBe("omu&co");
    expect(details.errorCode).toBeUndefined();
  });

  it("is still STALE after a context change once the connection has stopped", async () => {
    const t = setup([feature("omu&co")]);
    await t.start();
    t.repo().notify(SSEResultState.Failure, null, "test");
    await tick();

    try {
      await OpenFeature.setContext({ targetingKey: "orm" });
      await tick();
      expect(t.client.providerStatus).toBe(ProviderStatus.STALE);
    } finally {
      await OpenFeature.setContext({});
    }
  });

  it("evaluating locally, a context it cannot use only affects the resolutions", async () => {
    const t = setup([feature("omu&co")]);
    const read = () => t.client.getStringDetails("kwong_pastry", "chago");
    const invalid = { targetingKey: "lingling", shop: { name: "omu&co" } as never };
    try {
      await OpenFeature.setContext(invalid);
      await t.start();
      expect(read()).toMatchObject({ value: "chago", errorCode: ErrorCode.INVALID_CONTEXT });

      await OpenFeature.setContext({ targetingKey: "orm" });
      expect(read()).toMatchObject({ value: "omu&co" });
      await OpenFeature.setContext(invalid);
      expect(read()).toMatchObject({ value: "chago", errorCode: ErrorCode.INVALID_CONTEXT });
      expect(t.client.providerStatus).toBe(ProviderStatus.READY);
    } finally {
      await OpenFeature.setContext({});
    }
  });

  it("fails as fatal when the connection is rejected before any features", async () => {
    const t = setup("fail");

    await expect(t.start()).rejects.toThrow();

    expect(t.client.providerStatus).toBe(ProviderStatus.FATAL);
    expect(t.client.getStringDetails("kwong_pastry", "chago").errorCode).toBe(
      ErrorCode.PROVIDER_FATAL,
    );
  });

  it("evaluates strategies locally: SPLIT for a percentage rollout, TARGETING_MATCH for attributes", async () => {
    const strategies = [
      {
        id: "chago",
        value: "mango",
        attributes: [
          { conditional: "EQUALS", fieldName: "country", type: "STRING", values: ["nz"] },
        ],
      },
      { id: "omu-co", value: "durian", percentage: 1000000, attributes: [] },
    ] as unknown as FeatureRolloutStrategy[];
    const t = setup([{ ...feature("plain"), strategies } as FeatureState]);
    await t.start();

    await OpenFeature.setContext({ targetingKey: "lingling", country: "nz" });
    expect(t.client.getStringDetails("kwong_pastry", "x")).toMatchObject({
      value: "mango",
      reason: "TARGETING_MATCH",
      variant: "chago",
    });

    await OpenFeature.setContext({ targetingKey: "lingling", country: "au" });
    expect(t.client.getStringDetails("kwong_pastry", "x")).toMatchObject({
      value: "durian",
      reason: "SPLIT",
      variant: "omu-co",
    });
  });

  it("converts an interceptor's string to the kind asked for", async () => {
    const t = setup(
      [
        {
          id: "keep-silent-id",
          key: "keep_silent",
          version: 1,
          type: FeatureValueType.Boolean,
          value: false,
          l: false,
        } as FeatureState,
      ],
      { keep_silent: "true" },
    );
    await t.start();

    expect(t.client.getBooleanDetails("keep_silent", false)).toMatchObject({
      value: true,
      reason: "STATIC",
    });
  });

  it("matches a date-time strategy against a Date in the context", async () => {
    const strategies = [
      {
        id: "always-wonder",
        value: "early bird",
        attributes: [
          {
            conditional: "LESS",
            fieldName: "signedUp",
            type: "DATETIME",
            values: ["2026-01-01T00:00:00Z"],
          },
        ],
      },
    ] as unknown as FeatureRolloutStrategy[];
    const t = setup([{ ...feature("plain"), strategies } as FeatureState]);
    await t.start();

    await OpenFeature.setContext({
      targetingKey: "orm",
      signedUp: new Date("2025-06-01T08:00:00Z"),
    });
    expect(t.client.getStringDetails("kwong_pastry", "x")).toMatchObject({
      value: "early bird",
      reason: "TARGETING_MATCH",
      variant: "always-wonder",
    });

    await OpenFeature.setContext({
      targetingKey: "orm",
      signedUp: new Date("2026-06-01T08:00:00Z"),
    });
    expect(t.client.getStringDetails("kwong_pastry", "x")).toMatchObject({
      value: "plain",
      reason: "STATIC",
    });
  });
});

// featurehub-protocol.yaml context_change.single_context.synchronous_resolution
describe("FeatureHubWebProvider with a server-evaluated key", () => {
  /** answers a context's request when told to */
  class ContextEdge implements EdgeService {
    readonly headers: string[] = [];
    constructor(private readonly repo: InternalFeatureRepository) {}

    async contextChange(header: string): Promise<void> {
      this.headers.push(header);
      if (header === "plan=free") this.answer("always wonder");
    }
    answer(value: string) {
      this.repo.notify(SSEResultState.Features, [feature(value)], "test");
    }
    clientEvaluated = () => false;
    requiresReplacementOnHeaderChange = () => false;
    close(): void {}
    poll = () => Promise.resolve();
  }

  async function start(waitForReadyMs = 1000) {
    const domain = `lingorm-${++domainCount}`;
    let edge: ContextEdge | undefined;
    let repo: InternalFeatureRepository | undefined;
    const client = OpenFeature.getClient(domain);
    const events: string[] = [];
    client.addHandler(ClientProviderEvents.Reconciling, () => events.push("RECONCILING"));

    await OpenFeature.setContext(domain, { plan: "free" });
    await OpenFeature.setProviderAndWait(
      domain,
      new FeatureHubWebProvider({
        host: "http://localhost:8085",
        apiKey: "default/env-ling/sirilak",
        waitForReadyMs,
        configFactory: (options) => {
          const config = new EdgeFeatureHubConfig(options.host, options.apiKey);
          config.edgeServiceProvider((r) => {
            repo = r;
            edge = new ContextEdge(r);
            return edge;
          });
          return config;
        },
      }),
    );
    return {
      events,
      edge: edge!,
      repo: repo!,
      setContext: (plan: string) => OpenFeature.setContext(domain, { plan }),
      read: () => client.getStringDetails("kwong_pastry", "chago"),
    };
  }

  afterEach(async () => {
    await OpenFeature.clearProviders();
    await OpenFeature.clearContexts();
  });

  it("fetches the features for the context, once", async () => {
    const t = await start();

    expect(t.read()).toMatchObject({ value: "always wonder", reason: "STATIC" });
    t.read();
    await t.setContext("free");

    expect(t.edge.headers).toEqual(["plan=free"]);
    expect(t.events).toEqual([]);
  });

  it("reconciles a context change: the previous values are STALE until the new features arrive", async () => {
    const t = await start();

    const changed = t.setContext("paid");
    expect(t.events).toEqual(["RECONCILING"]);
    expect(t.read()).toMatchObject({ value: "always wonder", reason: "STALE" });

    t.edge.answer("keep silent");
    await changed;
    expect(t.read()).toMatchObject({ value: "keep silent", reason: "STATIC" });
    expect(t.edge.headers).toEqual(["plan=free", "plan=paid"]);
  });

  it("is not ready once waitForReadyMs has passed, until the features arrive", async () => {
    const t = await start(100);

    await t.setContext("paid");
    await tick();
    expect(t.read()).toMatchObject({ value: "chago", errorCode: ErrorCode.PROVIDER_NOT_READY });

    t.edge.answer("keep silent");
    expect(t.read()).toMatchObject({ value: "keep silent", reason: "STATIC" });
  });

  it("serves only the context whose features it holds once the connection has stopped", async () => {
    const t = await start();
    t.repo.notify(SSEResultState.Failure, null, "test");

    await t.setContext("paid");
    expect(t.read()).toMatchObject({ value: "chago", errorCode: ErrorCode.PROVIDER_NOT_READY });
    await t.setContext("free");
    expect(t.read()).toMatchObject({ value: "always wonder", reason: "STATIC" });
    expect(t.edge.headers).toEqual(["plan=free"]);
    expect(t.events).toEqual([]);
  });
});

// featurehub-protocol.yaml providers.context_change: invalid_context, same_context_again
describe("a server-evaluated key's difficult context changes", () => {
  const INVALID = { targetingKey: "ling", shop: { name: "omu&co" } as never };
  let headers: string[];
  let repo: InternalFeatureRepository;
  let events: string[];
  let client: ReturnType<typeof OpenFeature.getClient>;
  let domain: string;
  /** answers the first request with no features held, or not at all */
  let first: "features" | "reject" | "nothing";

  const answer = (value: string) => repo.notify(SSEResultState.Features, [feature(value)], "test");
  const reject = () => repo.notify(SSEResultState.Failure, null, "test");
  // one user, whose plan changes: a server-evaluated key is never for two
  const setContext = (plan: string) =>
    OpenFeature.setContext(domain, { targetingKey: "ling", plan });
  const read = () => client.getStringDetails("kwong_pastry", "tofu");
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function start(waitForReadyMs = 1000) {
    client = OpenFeature.getClient(domain);
    client.addHandler(ProviderEvents.Ready, () => events.push("READY"));
    client.addHandler(ProviderEvents.Stale, () => events.push("STALE"));
    client.addHandler(ProviderEvents.Error, () => events.push("ERROR"));
    client.addHandler(ClientProviderEvents.ContextChanged, () => events.push("CONTEXT_CHANGED"));
    return OpenFeature.setProviderAndWait(
      domain,
      new FeatureHubWebProvider({
        host: "http://localhost:8085",
        apiKey: "default/env-ling/sirilak",
        waitForReadyMs,
        configFactory: (options) => {
          const config = new EdgeFeatureHubConfig(options.host, options.apiKey);
          config.edgeServiceProvider((r) => {
            repo = r;
            return {
              contextChange: async (header) => {
                headers.push(header);
                if (headers.length > 1) return;
                if (first === "features") answer("for free");
                if (first === "reject") reject();
              },
              clientEvaluated: () => false,
              requiresReplacementOnHeaderChange: () => false,
              close: () => {},
              poll: () => Promise.resolve(),
            };
          });
          return config;
        },
      }),
    );
  }

  beforeEach(async () => {
    domain = `chago-${++domainCount}`;
    headers = [];
    events = [];
    first = "features";
    await setContext("free");
  });

  afterEach(async () => {
    await OpenFeature.clearProviders();
    await OpenFeature.clearContexts();
  });

  it.each(["arrive", "time out"])(
    "an invalid context while a valid one is pending is ERROR, though its features then %s",
    async (then) => {
      await start(then === "arrive" ? 1000 : 80);
      events = [];

      void setContext("paid");
      await wait(5);
      await OpenFeature.setContext(domain, INVALID);
      expect(client.providerStatus).toBe(ProviderStatus.ERROR);
      expect(events).toEqual(["ERROR"]);
      expect(read()).toMatchObject({ value: "tofu", errorCode: ErrorCode.INVALID_CONTEXT });

      if (then === "arrive") answer("for paid");
      await wait(150);
      expect(events).toEqual(["ERROR"]);
      expect(client.providerStatus).toBe(ProviderStatus.ERROR);

      const again = setContext("paid");
      if (then !== "arrive") answer("for paid");
      await again;
      await wait(5);
      expect(events).toEqual(["ERROR", "CONTEXT_CHANGED"]);
      expect(client.providerStatus).toBe(ProviderStatus.READY);
      expect(read()).toMatchObject({ value: "for paid", reason: "STATIC" });
    },
  );

  it("an invalid context with none pending is ERROR, and going back fetches nothing", async () => {
    await start();
    events = [];
    await OpenFeature.setContext(domain, INVALID);
    expect(client.providerStatus).toBe(ProviderStatus.ERROR);
    await setContext("free");
    expect(events).toEqual(["ERROR", "CONTEXT_CHANGED"]);
    expect(client.providerStatus).toBe(ProviderStatus.READY);
    expect(read()).toMatchObject({ value: "for free" });
    expect(headers).toEqual(["plan=free,userkey=ling"]);
  });

  it("a connection that stops during an invalid context is STALE once a valid one ends it", async () => {
    await start();
    events = [];
    await OpenFeature.setContext(domain, INVALID);
    reject();
    await wait(5);
    expect(events).toEqual(["ERROR"]);
    await setContext("free");
    await wait(5);
    expect(client.providerStatus).toBe(ProviderStatus.STALE);
    expect(read()).toMatchObject({ value: "for free" });
  });

  it("an invalid context to start with makes no request, and the next valid one starts it", async () => {
    await OpenFeature.setContext(domain, INVALID);
    await expect(start()).rejects.toMatchObject({ code: ErrorCode.INVALID_CONTEXT });
    expect(headers).toEqual([]);
    expect(client.providerStatus).toBe(ProviderStatus.ERROR);
    expect(read().errorCode).toBe(ErrorCode.INVALID_CONTEXT);

    await setContext("free");
    expect(client.providerStatus).toBe(ProviderStatus.READY);
    expect(read()).toMatchObject({ value: "for free" });
  });

  it("a rejection of the valid context that starts it is fatal", async () => {
    first = "reject";
    await OpenFeature.setContext(domain, INVALID);
    await expect(start()).rejects.toThrow();
    await setContext("free");
    await wait(5);
    expect(client.providerStatus).toBe(ProviderStatus.FATAL);
  });

  it("a single feature for the awaited context is not mixed with the values from before", async () => {
    await start();
    const changed: unknown[] = [];
    client.addHandler(ProviderEvents.ConfigurationChanged, (e) => changed.push(e?.flagsChanged));

    const paid = setContext("paid");
    repo.notify(SSEResultState.Feature, { ...feature("for paid"), version: 2 }, "test");
    await wait(5);
    expect(read()).toMatchObject({ value: "for free", reason: "STALE" });
    expect(changed).toEqual([]);

    reject();
    await paid;
    await setContext("free");
    expect(read()).toMatchObject({ value: "for free" });
  });

  // featurehub-protocol.yaml single_context.one_user
  it.each([
    ["another user", { targetingKey: "orm", plan: "free" }],
    ["a sign-out", { plan: "free" }],
  ])("refuses %s until the user's own context is given again", async (_, other) => {
    await start();
    events = [];
    await OpenFeature.setContext(domain, other);
    expect(client.providerStatus).toBe(ProviderStatus.ERROR);
    expect(events).toEqual(["ERROR"]);
    expect(read()).toMatchObject({ value: "tofu", errorCode: ErrorCode.INVALID_CONTEXT });
    expect(read().errorMessage).toMatch(/create a new one/);
    expect(read().errorMessage).not.toMatch(/ling|orm/);
    expect(headers).toEqual(["plan=free,userkey=ling"]);
    expect(repo.readyness).toBe(Readyness.Ready);

    await setContext("free");
    expect(client.providerStatus).toBe(ProviderStatus.READY);
    expect(read()).toMatchObject({ value: "for free" });
    expect(headers).toHaveLength(1);
  });

  it("refuses a sign-in", async () => {
    await OpenFeature.setContext(domain, { plan: "free" });
    await start();
    await setContext("free");
    expect(client.providerStatus).toBe(ProviderStatus.ERROR);
    expect(read().errorCode).toBe(ErrorCode.INVALID_CONTEXT);
    expect(headers).toEqual(["plan=free"]);
  });

  it("refuses another user given while it is still initialising", async () => {
    first = "nothing";
    const started = start().catch(() => {});
    await wait(5);
    await OpenFeature.setContext(domain, { targetingKey: "orm" });
    answer("for free");
    await started;
    await wait(5);
    expect(read()).toMatchObject({ value: "tofu", errorCode: ErrorCode.INVALID_CONTEXT });
    expect(client.providerStatus).toBe(ProviderStatus.ERROR);
    expect(headers).toEqual(["plan=free,userkey=ling"]);

    await setContext("free");
    expect(client.providerStatus).toBe(ProviderStatus.READY);
    expect(read()).toMatchObject({ value: "for free" });
  });

  it("the same change again waits for what is left of the first wait, then a full one", async () => {
    await start(600);
    const began = Date.now();
    const ended: number[] = [];
    const end = () => ended.push(Date.now() - began);

    const one = setContext("paid").then(end);
    await wait(300);
    await Promise.all([one, setContext("paid").then(end)]);
    expect(headers).toEqual(["plan=free,userkey=ling", "plan=paid,userkey=ling"]);
    ended.forEach((ms) => {
      expect(ms).toBeGreaterThanOrEqual(590);
      expect(ms).toBeLessThan(850);
    });

    const third = Date.now();
    await setContext("paid");
    expect(Date.now() - third).toBeGreaterThanOrEqual(590);
  });
});

describe("a context change whose features arrive late", () => {
  afterEach(async () => {
    await OpenFeature.clearProviders();
  });

  it("reports the flags changed, though no version has, and only when it was late", async () => {
    const domain = "omu-co-late";
    let repo!: InternalFeatureRepository;
    const answer = (value: string) =>
      repo.notify(SSEResultState.Features, [feature(value)], "test");
    let asked = 0;
    const provider = new FeatureHubWebProvider({
      host: "http://localhost:8085",
      apiKey: "default/env-ling/server-key",
      waitForReadyMs: 60,
      configFactory: (options) => {
        const config = new EdgeFeatureHubConfig(options.host, options.apiKey);
        config.edgeServiceProvider((r) => {
          repo = r;
          return {
            contextChange: async () => {
              if (asked++ === 0) answer("mango");
            },
            clientEvaluated: () => false,
            requiresReplacementOnHeaderChange: () => false,
            close: () => {},
            poll: () => Promise.resolve(),
          };
        });
        return config;
      },
    });
    const client = OpenFeature.getClient(domain);
    const changed: unknown[] = [];
    client.addHandler(ProviderEvents.ConfigurationChanged, (e) => changed.push(e?.flagsChanged));
    await OpenFeature.setProviderAndWait(domain, provider);

    await OpenFeature.setContext(domain, { plan: "paid" });
    // read in the very millisecond the wait ended
    const { contextChangedAt } = provider as unknown as { contextChangedAt: number };
    const clock = vi.spyOn(Date, "now").mockReturnValue(contextChangedAt + 60);
    const details = client.getStringDetails("kwong_pastry", "chago");
    clock.mockRestore();
    expect(details.errorCode).toBe(ErrorCode.PROVIDER_NOT_READY);
    expect(changed).toEqual([]);
    answer("durian");
    await tick();
    expect(changed).toEqual([["kwong_pastry"]]);
    expect(client.getStringValue("kwong_pastry", "chago")).toBe("durian");

    const inTime = OpenFeature.setContext(domain, { plan: "gold" });
    await tick();
    answer("tofu");
    await inTime;
    await tick();
    expect(client.getStringValue("kwong_pastry", "chago")).toBe("tofu");
    expect(changed.length).toBe(1);
  });
});

// featurehub-protocol.yaml polling_transport.passive_polling.awaiting_with_zero_interval
describe("a context change with a polling interval of 0, whose request fails", () => {
  let up: boolean;
  let requests: number;

  beforeEach(() => {
    up = true;
    requests = 0;
    vi.stubGlobal("window", {});
    vi.stubGlobal("fetch", async () => {
      requests++;
      await new Promise((r) => setTimeout(r, 20));
      if (!up) return new Response("", { status: 503 });
      const value = `mango ${requests}`;
      const features = [
        { id: "1", key: "kwong_pastry", version: 1, type: "STRING", value, l: false },
      ];
      return new Response(JSON.stringify([{ id: "env-ling", features }]));
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await OpenFeature.clearProviders();
    await OpenFeature.clearContexts();
  });

  it.each([
    ["passive", { cacheTimeToLiveMs: 0 }],
    ["active", { transport: "polling" as const, pollIntervalMs: 0 }],
  ])("ends then, and asking again makes a new request (%s)", async (mode, options) => {
    const domain = `zero-${mode}`;
    const setPlan = (plan: string) =>
      OpenFeature.setContext(domain, { targetingKey: "ling", plan });
    const client = OpenFeature.getClient(domain);
    await setPlan("free");
    await OpenFeature.setProviderAndWait(
      domain,
      new FeatureHubWebProvider({
        host: "http://localhost:8085",
        apiKey: "default/env-ling/server",
        waitForReadyMs: 4000,
        ...options,
      }),
    );
    const before = requests;
    const held = `mango ${before}`;
    expect(client.getStringValue("kwong_pastry", "chago")).toBe(held);

    up = false;
    const started = Date.now();
    const first = setPlan("paid");
    await tick();
    expect(client.getStringValue("kwong_pastry", "chago")).toBe(held); // still being asked for
    await Promise.all([first, setPlan("paid")]); // the second waits for the same request
    expect(Date.now() - started).toBeLessThan(1000);
    expect(requests).toBe(before + 1);
    expect(client.getStringDetails("kwong_pastry", "chago")).toMatchObject({
      value: "chago",
      errorCode: ErrorCode.PROVIDER_NOT_READY,
    });

    up = true;
    await setPlan("paid");
    expect(requests).toBe(before + 2);
    expect(client.getStringValue("kwong_pastry", "chago")).toBe(`mango ${before + 2}`);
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
      vi.stubGlobal("window", {});
      vi.stubGlobal("fetch", async () => {
        requests++;
        if (!up) return new Response("", { status: 503 });
        const features = [
          { id: "1", key: "kwong_pastry", version: 1, type: "STRING", value: "durian", l: false },
        ];
        return new Response(JSON.stringify([{ id: "env-ling", features }]));
      });
      const provider = new FeatureHubWebProvider({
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

// featurehub-protocol.yaml providers.initialisation.first_request
describe("the first request with a server-evaluated key", () => {
  const lings = { targetingKey: "ling", plan: "free" };
  const provider = (options: object) =>
    new FeatureHubWebProvider({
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
    vi.stubGlobal("window", {});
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
    vi.stubGlobal("window", {});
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
    vi.stubGlobal("window", {});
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

// featurehub-protocol.yaml conformance another-user-after-restart
describe("a provider with a server-evaluated key that is closed and initialised again", () => {
  const ling = (plan: string) => ({ targetingKey: "ling", plan });
  const REFUSED = { value: "tofu", errorCode: ErrorCode.INVALID_CONTEXT };

  function create(apiKey: string, failsFirst = false) {
    const headers: string[] = [];
    const closed: string[] = [];
    const provider = new FeatureHubWebProvider({
      host: "http://localhost:8085",
      apiKey,
      waitForReadyMs: 200,
      configFactory: (options) => {
        const config = new EdgeFeatureHubConfig(options.host, options.apiKey);
        config.edgeServiceProvider((repo) => {
          const answer = (value: string) =>
            repo.notify(SSEResultState.Features, [feature(value)], "test");
          return {
            contextChange: async (header) => {
              headers.push(header);
              if (!failsFirst || headers.length > 1) answer(`for ${header}`);
            },
            clientEvaluated: () => apiKey.includes("*"),
            requiresReplacementOnHeaderChange: () => false,
            close: () => void closed.push("closed"),
            poll: async () => {
              if (apiKey.includes("*")) answer("for everyone");
            },
          };
        });
        return config;
      },
    });
    const read = (context: object) =>
      provider.resolveStringEvaluation("kwong_pastry", "tofu", context as never, console);
    return { provider, headers, read, closed };
  }

  it("starts afresh when initialised again without being closed, after failing", async () => {
    const { provider, headers, read, closed } = create("default/env-ling/sirilak", true);
    await expect(provider.initialize(ling("free"))).rejects.toThrow("did not become ready");
    expect(closed).toEqual([]);
    await provider.initialize(ling("free"));
    expect(closed).toEqual(["closed"]);
    expect(headers).toHaveLength(2);
    expect(read(ling("free"))).toMatchObject({ value: "for plan=free,userkey=ling" });
    await provider.onClose();
  });

  it.each([
    ["another user", { targetingKey: "orm", plan: "free" }],
    ["a sign-out", { plan: "free" }],
  ])("is still for the same user, refusing %s", async (_, other) => {
    const { provider, headers, read } = create("default/env-ling/sirilak");
    await provider.initialize(ling("free"));
    await provider.onClose();

    // while it is closed
    expect(read(other)).toMatchObject(REFUSED);
    await expect(provider.onContextChange(ling("free"), other)).rejects.toMatchObject({
      code: ErrorCode.INVALID_CONTEXT,
    });

    // starting again
    const restarted = provider.initialize(other);
    await expect(restarted).rejects.toThrow(/create a new one/);
    await expect(restarted).rejects.not.toThrow(/ling|orm/);
    expect(read(other)).toMatchObject(REFUSED);
    expect(headers).toEqual(["plan=free,userkey=ling"]);

    // the same user's plan may change
    await provider.initialize(ling("paid"));
    expect(read(ling("paid"))).toMatchObject({ value: "for plan=paid,userkey=ling" });
    await expect(provider.onContextChange(ling("paid"), other)).rejects.toMatchObject({
      code: ErrorCode.INVALID_CONTEXT,
    });
    expect(read(other)).toMatchObject(REFUSED);
    expect(headers).toEqual(["plan=free,userkey=ling", "plan=paid,userkey=ling"]);
    await provider.onClose();
  });

  it("is not in error for the user's own context after refusing another while closed", async () => {
    const { provider, read } = create("default/env-ling/sirilak");
    await provider.initialize(ling("free"));
    await provider.onClose();
    await expect(provider.onContextChange(ling("free"), {})).rejects.toThrow();
    await provider.onContextChange({}, ling("free"));
    await provider.initialize(ling("free"));
    expect(read(ling("free"))).toMatchObject({ value: "for plan=free,userkey=ling" });
    await provider.onClose();
  });

  it("takes any user with a client-evaluated key", async () => {
    const { provider, read } = create("default/env-ling/kornaphat*sirilak");
    await provider.initialize(ling("free"));
    await provider.onClose();
    await provider.initialize({ targetingKey: "orm" });
    expect(read({ targetingKey: "orm" })).toMatchObject({ value: "for everyone" });
    await provider.onClose();
  });
});

// featurehub-protocol.yaml conformance user-known-before-initialisation
describe("a server-evaluated key whose user is known before the web provider is initialised", () => {
  const ling = (plan: string) => ({ targetingKey: "ling", plan });
  const FREE = "plan=free,userkey=ling";
  const PAID = "plan=paid,userkey=ling";

  /** the application has built the config's context itself */
  async function given() {
    const requests: string[] = [];
    const silent = new Set<string>();
    const config = new EdgeFeatureHubConfig("http://localhost:8085", "default/env-ling/sirilak");
    config.edgeServiceProvider((repo) => ({
      contextChange: async (header) => {
        requests.push(header);
        if (silent.has(header)) return;
        repo.notify(SSEResultState.Features, [feature(`for ${header}`)], "test");
      },
      clientEvaluated: () => false,
      requiresReplacementOnHeaderChange: () => false,
      close: () => {},
      poll: async () => {},
    }));
    await config.newContext().userKey("ling").attributeValue("plan", "free").build();
    const provider = new FeatureHubWebProvider({
      host: "http://localhost:8085",
      apiKey: "default/env-ling/sirilak",
      waitForReadyMs: 50,
      configFactory: () => config,
    });
    const read = (context: object) =>
      provider.resolveStringEvaluation("kwong_pastry", "tofu", context as never, console);
    return { config, provider, requests, silent, read };
  }

  it.each([
    ["another user", { targetingKey: "orm", plan: "free" }],
    ["a sign-out", {}],
  ])("refuses %s, with no request, until its own user is given", async (_, other) => {
    const { config, provider, requests, read } = await given();
    await expect(provider.initialize(other)).rejects.toMatchObject({
      code: ErrorCode.INVALID_CONTEXT,
    });
    await expect(provider.onContextChange({}, other)).rejects.toMatchObject({
      code: ErrorCode.INVALID_CONTEXT,
    });
    expect(read(other)).toMatchObject({ value: "tofu", errorCode: ErrorCode.INVALID_CONTEXT });
    expect(requests).toEqual([FREE]);
    expect(config.closed).toBe(false);

    await provider.onContextChange(other, ling("paid"));
    expect(read(ling("paid"))).toMatchObject({ value: `for ${PAID}` });
    expect(read(other)).toMatchObject({ value: "tofu", errorCode: ErrorCode.INVALID_CONTEXT });
    expect(requests).toEqual([FREE, PAID]);
    await provider.onClose();
  });

  it("uses the features that its user already has", async () => {
    const { provider, read } = await given();
    await provider.initialize(ling("free"));
    const resolution = read(ling("free"));
    expect(resolution).toMatchObject({ value: `for ${FREE}` });
    expect(resolution.reason).not.toBe("STALE");
    await provider.onClose();
  });

  it("does not take the features held for the user's plan to be another plan's", async () => {
    const { provider, silent, read } = await given();
    silent.add(PAID);
    await expect(provider.initialize(ling("paid"))).rejects.toThrow("did not become ready");
    await tick();
    expect(read(ling("paid"))).toMatchObject({
      value: "tofu",
      errorCode: ErrorCode.PROVIDER_NOT_READY,
    });
    await provider.onClose();
  });
});
