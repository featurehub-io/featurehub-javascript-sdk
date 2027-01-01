import { afterEach, describe, expect, it, vi } from "vitest";

import {
  EdgeFeatureHubConfig,
  FeatureHubPollingClient,
  type FeatureState,
  FeatureValueType,
  type InternalFeatureRepository,
  PollingBase,
  Readyness,
  SSEResultState,
  webCryptoHexHash,
} from "../index";

// featurehub-protocol.yaml polling_transport.context_changed: same_context, initialised_again

const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const pastry = (value: string, version = 1) =>
  ({ id: "1", key: "kwong_pastry", version, type: FeatureValueType.String, value }) as FeatureState;
const url = "http://localhost:8085";
class TestPoller extends PollingBase {}

/** an application's own connection, for the one user ling */
function own(contextChange: (header: string, repository: InternalFeatureRepository) => unknown) {
  const config = new EdgeFeatureHubConfig(url, "default/ling");
  const repository = config.repository() as InternalFeatureRepository;
  const told: string[] = [];
  let made = 0;
  config.edgeServiceProvider(() => {
    made++;
    return {
      contextChange: async (header: string) => {
        told.push(header.replace(",userkey=ling", ""));
        await contextChange(header, repository);
      },
      clientEvaluated: () => false,
      requiresReplacementOnHeaderChange: () => false,
      close: () => {},
      poll: () => Promise.resolve(),
    };
  });
  const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
  return { config, repository, told, context, made: () => made };
}

describe("an application's own connection", () => {
  it("is asked once if a listener told of the change builds the same context", async () => {
    const { config, told, context } = own((header, repository) =>
      repository.notify(SSEResultState.Features, [pastry(header)], "omu"),
    );
    await context.build();
    let stale = 0;
    let ended = false;
    config.addReadinessListener((readiness) => {
      if (readiness !== Readyness.Stale) return;
      stale++;
      void context.build().then(() => (ended = true));
    });
    await context.attributeValue("plan", ["paid"]).build();
    await wait();
    expect(stale).toBe(1);
    expect(told).toEqual(["plan=free", "plan=paid"]);
    expect(ended).toBe(true);
    expect(context.getString("kwong_pastry")).toBe("plan=paid,userkey=ling");
    config.forceClose();
  });

  it.each([true, false])(
    "is asked once while its request is in flight, and again only if that fails (%s)",
    async (fails) => {
      let answer = () => {};
      const { config, told, context } = own(async (header, repository) => {
        await new Promise<void>((r) => (answer = r));
        if (fails) throw new Error("chago");
        repository.notify(SSEResultState.Features, [pastry(header)], "omu");
      });
      let ended = 0;
      const builds = [1, 2, 3].map(() => context.build().then(() => ended++));
      await wait();
      expect(told).toEqual(["plan=free"]);
      expect(ended).toBe(0);
      answer();
      await Promise.all(builds);

      const again = context.build();
      await wait();
      expect(told.length).toBe(fails ? 2 : 1);
      answer();
      await again;
      config.forceClose();
    },
  );

  it("is not asked for a context that cannot be sent, and building that ends at once", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    const { config, told, context } = own((header, repository) =>
      repository.notify(SSEResultState.Features, [pastry(header)], "omu"),
    );
    try {
      await context.build();
      const ended = context
        .attributeValue("plan", ["\uD800"]) // half of a surrogate pair
        .build()
        .then(() => "ended");
      expect(await Promise.race([ended, wait(500)])).toBe("ended");
      await wait();
      expect(unhandled).toEqual([]);
      expect(told).toEqual(["plan=free"]);
      await context.attributeValue("plan", ["paid"]).build();
      expect(told).toEqual(["plan=free", "plan=paid"]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      config.forceClose();
    }
  });

  it("is asked for the newest plan if it changes while a request is in flight", async () => {
    const answers: Array<() => void> = [];
    const { config, told, context } = own(
      (_header, _repository) => new Promise<void>((r) => answers.push(r)),
    );
    const free = context.build();
    const paid = context.attributeValue("plan", ["paid"]).build();
    const back = context.attributeValue("plan", ["free"]).build();
    await wait();
    expect(told).toEqual(["plan=free", "plan=paid", "plan=free"]);
    answers.forEach((answer) => answer());
    await Promise.all([free, paid, back]);
    config.forceClose();
  });

  it("is asked itself if it replaces one whose request is in flight", async () => {
    const { config, told, context, made } = own(() => new Promise(() => {}));
    void context.build();
    await wait();
    config.closeEdge();
    void config.newContext().build();
    await wait();
    expect(made()).toBe(2);
    expect(told).toEqual(["plan=free", "plan=free"]);
    config.forceClose();
  });

  it("does not hold up a store that waits for the same context when it is told of it", async () => {
    const { config, repository, told, context } = own((header, repo) =>
      repo.notify(SSEResultState.Features, [pastry(header)], "omu"),
    );
    repository.registerRawUpdateFeatureListener({
      processUpdate: () => {},
      processUpdates: () => {},
      deleteFeature: () => {},
      close: () => {},
      connected: true,
      configChanged: () => {},
      contextChanged: async () => {
        await context.build();
      },
    });
    const started = Date.now();
    await context.build();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(told).toEqual(["plan=free"]);
    config.forceClose();
  });

  it("has answered if it brings a full set and then fails, but not if it fails first", async () => {
    let brings = false;
    const { config, told, context } = own((header, repository) => {
      if (brings) repository.notify(SSEResultState.Features, [pastry(header)], "omu");
      throw new Error("chago");
    });
    await context.build();
    brings = true;
    await context.build();
    expect(told.length).toBe(2);
    await context.build();
    expect(told.length).toBe(2);
    expect(context.getString("kwong_pastry")).toBe("plan=free,userkey=ling");
    config.forceClose();
  });
});

describe("initialising again with an interval of 0", () => {
  let config: EdgeFeatureHubConfig;
  afterEach(() => config.forceClose());

  const start = (key: string, interval = 0) => {
    const outcomes: Array<() => Promise<void>> = [];
    config = new EdgeFeatureHubConfig(url, `default/${key}`);
    config.restActive(interval);
    const repository = config.repository() as InternalFeatureRepository;
    const poll = vi.fn(() => (outcomes.shift() ?? (() => Promise.resolve()))());
    config.edgeServiceProvider(() => ({
      poll,
      contextChange: () => Promise.resolve(),
      clientEvaluated: () => config.clientEvaluated(),
      requiresReplacementOnHeaderChange: () => false,
      close: () => {},
    }));
    return { repository, poll, outcomes };
  };
  const fail = () => Promise.reject(new Error("503"));

  it("asks once more if no request has succeeded, though a store has brought features", async () => {
    const { repository, poll, outcomes } = start("ling*kwong");
    outcomes.push(fail, fail, async () => {
      repository.notify(SSEResultState.Features, [pastry("tofu", 2)], "polling");
    });
    config.init();
    config.init(); // the first is in flight
    await wait();
    expect(poll).toHaveBeenCalledTimes(1);
    repository.notify(SSEResultState.Features, [pastry("stored")], "redis-store");

    config.init();
    await wait();
    expect(poll).toHaveBeenCalledTimes(2);
    await config.waitForReady(20); // waiting is not asking
    expect(poll).toHaveBeenCalledTimes(2);

    config.init();
    await wait();
    expect(repository.feature("kwong_pastry").str).toBe("tofu");
    config.init();
    await wait();
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it.each([true, false])("asks FeatureHub (active polling: %s)", async (active) => {
    let requests = 0;
    let status = 503;
    vi.stubGlobal("fetch", async () => {
      requests++;
      const body = JSON.stringify([{ id: "e", features: [pastry("tofu")] }]);
      return new Response(status === 200 ? body : "", { status });
    });
    const provider = FeatureHubPollingClient.pollingClientProvider;
    FeatureHubPollingClient.pollingClientProvider = (options, u, frequency, callback) =>
      new (TestPoller as any)(u, frequency, webCryptoHexHash, options, callback);
    try {
      config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
      if (active) config.restActive(0);
      else config.restPassive(0);
      config.init();
      await wait(20);
      expect(requests).toBe(1);
      config.init();
      await wait(20);
      expect(requests).toBe(2);
      config.newContext().getString("kwong_pastry"); // a read asks for nothing
      await wait(20);
      expect(requests).toBe(2);

      status = 200;
      config.init();
      await wait(20);
      expect(config.newContext().getString("kwong_pastry")).toBe("tofu");
      config.init();
      await wait(20);
      expect(requests).toBe(3);
    } finally {
      FeatureHubPollingClient.pollingClientProvider = provider;
      vi.unstubAllGlobals();
    }
  });

  it("asks once more though the browser had kept features, as no request has succeeded", async () => {
    let requests = 0;
    let status = 503;
    vi.stubGlobal("fetch", async () => {
      requests++;
      const body = JSON.stringify([{ id: "e", features: [pastry("tofu", 2)] }]);
      return new Response(status === 200 ? body : "", { status });
    });
    // as the browser SDK's does
    class KeepsFeatures extends PollingBase {
      private brought = false;
      override async preload(): Promise<boolean> {
        if (!this.brought) {
          this.brought = true;
          this._callback([{ id: "e", features: [pastry("char-siu")] }], "browser-store");
        }
        return false;
      }
    }
    const provider = FeatureHubPollingClient.pollingClientProvider;
    FeatureHubPollingClient.pollingClientProvider = (options, u, frequency, callback) =>
      new (KeepsFeatures as any)(u, frequency, webCryptoHexHash, options, callback);
    try {
      config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
      config.restActive(0);
      config.init();
      await wait(20);
      expect(config.newContext().getString("kwong_pastry")).toBe("char-siu");
      expect(requests).toBe(1);

      status = 200;
      config.init();
      await wait(20);
      expect(config.newContext().getString("kwong_pastry")).toBe("tofu");
      config.init();
      await wait(20);
      expect(requests).toBe(2);
    } finally {
      FeatureHubPollingClient.pollingClientProvider = provider;
      vi.unstubAllGlobals();
    }
  });

  it("does not ask a connection that has failed for good", async () => {
    const { repository, poll, outcomes } = start("ling*kwong");
    outcomes.push(() => {
      repository.notify(SSEResultState.Failure, null, "omu");
      return Promise.reject(new Error("404"));
    });
    config.init();
    await wait();
    config.init();
    await wait();
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a server-evaluated key", "ling", 0],
    ["a longer interval", "ling*kwong", 60000],
  ])("does nothing with %s", async (_what, key, interval) => {
    const { poll, outcomes } = start(key, interval);
    outcomes.push(fail);
    config.init();
    await wait();
    config.init();
    await wait();
    expect(poll).toHaveBeenCalledTimes(1);
  });
});

it("init() does nothing once the config is closed, though its only request had failed", async () => {
  const config = new EdgeFeatureHubConfig(url, "default/ling/*orm");
  config.restPassive(0);
  let polls = 0;
  config.edgeServiceProvider(() => ({
    contextChange: () => Promise.resolve(),
    clientEvaluated: () => true,
    requiresReplacementOnHeaderChange: () => false,
    close: () => {},
    poll: () => {
      polls++;
      return Promise.reject(new Error("chago"));
    },
  }));
  config.init();
  await wait();
  config.forceClose();
  expect(() => config.init()).not.toThrow();
  expect(polls).toBe(1);
});
