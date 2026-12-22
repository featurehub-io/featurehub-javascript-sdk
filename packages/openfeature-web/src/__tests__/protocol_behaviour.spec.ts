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
  type FeatureRolloutStrategy,
  type FeatureState,
  type FeatureValueInterceptor,
  FeatureValueType,
  type InternalFeatureRepository,
  SSEResultState,
} from "featurehub-javascript-client-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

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

  it("fails initialisation on an initial context it cannot use, leaving no connection behind", async () => {
    const t = setup([feature("omu&co")]);
    await OpenFeature.setContext({ targetingKey: "lingling", shop: { name: "omu&co" } as never });

    try {
      await expect(t.start()).rejects.toThrow("shop");
      const config = t.config();
      expect(config === undefined || config.isClosed).toBe(true);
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
      if (header === "userkey=lingling") this.answer("always wonder");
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

    await OpenFeature.setContext(domain, { targetingKey: "lingling" });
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
      setContext: (targetingKey: string) => OpenFeature.setContext(domain, { targetingKey }),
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
    await t.setContext("lingling");

    expect(t.edge.headers).toEqual(["userkey=lingling"]);
    expect(t.events).toEqual([]);
  });

  it("reconciles a context change: the previous values are STALE until the new features arrive", async () => {
    const t = await start();

    const changed = t.setContext("orm");
    expect(t.events).toEqual(["RECONCILING"]);
    expect(t.read()).toMatchObject({ value: "always wonder", reason: "STALE" });

    t.edge.answer("keep silent");
    await changed;
    expect(t.read()).toMatchObject({ value: "keep silent", reason: "STATIC" });
    expect(t.edge.headers).toEqual(["userkey=lingling", "userkey=orm"]);
  });

  it("is not ready once waitForReadyMs has passed, until the features arrive", async () => {
    const t = await start(100);

    await t.setContext("orm");
    await tick();
    expect(t.read()).toMatchObject({ value: "chago", errorCode: ErrorCode.PROVIDER_NOT_READY });

    t.edge.answer("keep silent");
    expect(t.read()).toMatchObject({ value: "keep silent", reason: "STATIC" });
  });

  it("serves only the context whose features it holds once the connection has stopped", async () => {
    const t = await start();
    t.repo.notify(SSEResultState.Failure, null, "test");

    await t.setContext("orm");
    expect(t.read()).toMatchObject({ value: "chago", errorCode: ErrorCode.PROVIDER_NOT_READY });
    await t.setContext("lingling");
    expect(t.read()).toMatchObject({ value: "always wonder", reason: "STATIC" });
    expect(t.edge.headers).toEqual(["userkey=lingling"]);
    expect(t.events).toEqual([]);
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

    await OpenFeature.setContext(domain, { targetingKey: "orm" });
    expect(client.getStringDetails("kwong_pastry", "chago").errorCode).toBe(
      ErrorCode.PROVIDER_NOT_READY,
    );
    expect(changed).toEqual([]);
    answer("durian");
    await tick();
    expect(changed).toEqual([["kwong_pastry"]]);
    expect(client.getStringValue("kwong_pastry", "chago")).toBe("durian");

    const inTime = OpenFeature.setContext(domain, { targetingKey: "fiona" });
    await tick();
    answer("tofu");
    await inTime;
    await tick();
    expect(changed.length).toBe(1);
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
