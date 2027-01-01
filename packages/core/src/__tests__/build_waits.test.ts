import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EdgeFeatureHubConfig,
  FeatureHubPollingClient,
  type FeaturesFunction,
  FeatureValueType,
  PollingBase,
  Readyness,
  type RestOptions,
  ServerEvalFeatureContext,
} from "../index";

// With a server-evaluated key, build() waits for the newest context's features, for a limited time, whichever way
// they come (featurehub-protocol.yaml single_context.used_directly).

class TestPolling extends PollingBase {
  constructor(options: RestOptions, url: string, frequency: number, callback: FeaturesFunction) {
    super(url, frequency, () => Promise.resolve("sha"), options, callback);
  }
}

interface Request {
  plan: string;
  answer: () => void;
  fail: (status: number) => void;
}

describe("build() with polling and a server-evaluated key", () => {
  const originalProvider = FeatureHubPollingClient.pollingClientProvider;
  let requests: Array<Request>;
  let config: EdgeFeatureHubConfig;

  beforeEach(() => {
    vi.useFakeTimers();
    requests = [];
    FeatureHubPollingClient.pollingClientProvider = (options, url, frequency, callback) =>
      new TestPolling(options, url, frequency, callback);
    vi.stubGlobal(
      "fetch",
      (_url: string, init: { headers: Record<string, string> }) =>
        new Promise<Response>((resolve) => {
          const plan = (init.headers["x-featurehub"] ?? "").replace("plan=", "");
          const pastry = {
            id: "pastry-id",
            key: "kwong_pastry",
            version: 1,
            type: FeatureValueType.String,
            value: `for ${plan}`,
          };
          requests.push({
            plan,
            answer: () => resolve(new Response(JSON.stringify([{ id: "e", features: [pastry] }]))),
            fail: (status) => resolve(new Response("", { status })),
          });
        }),
    );
    config = new EdgeFeatureHubConfig("http://localhost", "default/ling/orm");
    config.restActive(60000);
  });

  afterEach(() => {
    config.forceClose();
    FeatureHubPollingClient.pollingClientProvider = originalProvider;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function watch(build: Promise<unknown>) {
    const state = { done: false };
    void build.then(() => (state.done = true));
    return state;
  }

  const settle = () => vi.advanceTimersByTimeAsync(5);

  it("stops waiting at its limit while FeatureHub returns errors, and uses the features when they come", async () => {
    const context = config.newContext().attributeValue("plan", "free");
    const build = watch(context.build());
    await settle();
    requests[0]!.fail(503);

    await vi.advanceTimersByTimeAsync(ServerEvalFeatureContext.featuresTimeoutMs - 100);
    expect(build.done).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(build.done).toBe(true);
    expect(config.readyness).toBe(Readyness.NotReady);

    while (requests.length < 2) await vi.advanceTimersByTimeAsync(1000);
    requests[1]!.answer();
    await settle();
    expect(context.getString("kwong_pastry")).toBe("for free");
  });

  it("waits for the newest context's features when it is overtaken by another change", async () => {
    const context = config.newContext().attributeValue("plan", "free");
    const first = watch(context.build());
    await settle();
    const second = watch(context.attributeValue("plan", "paid").build());
    await settle();

    requests[0]!.answer();
    await settle();
    expect(requests.map((r) => r.plan)).toEqual(["free", "paid"]);
    expect([first.done, second.done]).toEqual([false, false]);

    requests[1]!.answer();
    await settle();
    expect([first.done, second.done]).toEqual([true, true]);
    expect(context.getString("kwong_pastry")).toBe("for paid");
  });

  it("finishes with the newest change when its own request had failed and was waiting to be retried", async () => {
    const context = config.newContext().attributeValue("plan", "free");
    const first = watch(context.build());
    await settle();
    requests[0]!.fail(503);
    await settle();

    void context.attributeValue("plan", "paid").build();
    await settle();
    expect(first.done).toBe(false);
    requests[1]!.answer();
    await settle();
    expect(first.done).toBe(true);
    expect(context.getString("kwong_pastry")).toBe("for paid");
  });

  it("does not wait again for a context whose features came from another poll", async () => {
    const context = config.newContext().attributeValue("plan", "free");
    void context.build();
    await settle();
    requests[0]!.fail(503);
    await settle();

    void (context as ServerEvalFeatureContext).edgeService()!.poll();
    await settle();
    requests[1]!.answer();
    await settle();

    const again = watch(context.build());
    await settle();
    expect(again.done).toBe(true);
    expect(requests.length).toBe(2);
  });

  it.each<[string, () => void]>([
    ["is in flight", () => {}],
    ["is waiting to be retried", () => requests[0]!.fail(503)],
  ])("stops waiting when the config is closed while the request %s", async (_name, prepare) => {
    const build = watch(config.newContext().attributeValue("plan", "free").build());
    await settle();
    prepare();
    await settle();
    expect(build.done).toBe(false);

    config.forceClose();
    await settle();
    expect(build.done).toBe(true);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1); // at most the timeout of the request itself
  });

  it("stops waiting when FeatureHub rejects the key", async () => {
    const build = watch(config.newContext().attributeValue("plan", "free").build());
    await settle();
    requests[0]!.fail(404);
    await settle();
    expect(build.done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
