import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  EdgeFeatureHubConfig,
  FeatureHubEventSourceClient,
  type FeatureState,
  FeatureValueType,
  Readyness,
  ServerEvalFeatureContext,
} from "../index";

// With a server-evaluated key, build() waits for the context's features when streaming, as it does when polling
// (featurehub-protocol.yaml single_context.used_directly).

class Stream {
  readonly listeners = new Map<string, (e: unknown) => void>();
  onerror: ((e: unknown) => void) | undefined;
  readyState = 1;
  closed = false;

  constructor(readonly plan: string) {}

  addEventListener(name: string, listener: (e: unknown) => void) {
    this.listeners.set(name, listener);
  }

  close() {
    this.closed = true;
  }

  send(name: string, data: unknown) {
    this.listeners.get(name)!({ data: JSON.stringify(data), lastEventId: "" });
  }

  features() {
    const pastry: Partial<FeatureState> = {
      id: "pastry-id",
      key: "kwong_pastry",
      version: 1,
      type: FeatureValueType.String,
      value: `for ${this.plan}`,
      l: false,
    };
    this.send("features", [pastry]);
  }
}

describe("build() with streaming and a server-evaluated key", () => {
  const originalProvider = FeatureHubEventSourceClient.eventSourceProvider;
  const originalLimit = ServerEvalFeatureContext.featuresTimeoutMs;
  let streams: Array<Stream>;
  let config: EdgeFeatureHubConfig;

  beforeEach(() => {
    streams = [];
    FeatureHubEventSourceClient.eventSourceProvider = (_url, dict) => {
      const headers = (dict?.headers ?? {}) as Record<string, string>;
      const stream = new Stream((headers["x-featurehub"] ?? "").replace("plan=", ""));
      streams.push(stream);
      return stream as any;
    };
    config = new EdgeFeatureHubConfig("http://localhost", "default/ling/orm");
    config.streaming();
  });

  afterEach(() => {
    config.forceClose();
    FeatureHubEventSourceClient.eventSourceProvider = originalProvider;
    ServerEvalFeatureContext.featuresTimeoutMs = originalLimit;
    vi.useRealTimers();
  });

  /** whether the build has finished, once everything already under way has had time to run */
  async function finished(build: Promise<unknown>): Promise<boolean> {
    let done = false;
    void build.then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    return done;
  }

  it("waits for the first features", async () => {
    const context = config.newContext().attributeValue("plan", "free");
    const build = context.build();
    expect(await finished(build)).toBe(false);

    streams[0]!.features();
    await build;
    expect(context.getString("kwong_pastry")).toBe("for free");
  });

  it("waits for the new features when the context changes, which reads until then do not have", async () => {
    const context = config.newContext().attributeValue("plan", "free");
    const first = context.build();
    await finished(first);
    streams[0]!.features();
    await first;

    const second = context.attributeValue("plan", "paid").build();
    expect(await finished(second)).toBe(false);
    expect(config.readyness).toBe(Readyness.Stale);
    expect(context.getString("kwong_pastry")).toBe("for free");

    streams.at(-1)!.features();
    await second;
    expect(context.getString("kwong_pastry")).toBe("for paid");
  });

  it("waits for the features when the same context is built again before they arrive", async () => {
    const context = config.newContext().attributeValue("plan", "free");
    const builds = [context.build(), context.build()];
    expect(await finished(Promise.race(builds))).toBe(false);

    streams.at(-1)!.features();
    await Promise.all(builds);
    expect(context.getString("kwong_pastry")).toBe("for free");
  });

  it("waits for the newest context's features when it is overtaken by another change", async () => {
    const context = config.newContext().attributeValue("plan", "free");
    const first = context.build();
    expect(await finished(first)).toBe(false);
    const second = context.attributeValue("plan", "paid").build();
    expect(await finished(Promise.race([first, second]))).toBe(false);

    streams.at(-1)!.features();
    await Promise.all([first, second]);
    expect(context.getString("kwong_pastry")).toBe("for paid");
  });

  it("does not wait for ever, and still takes the features when they come", async () => {
    ServerEvalFeatureContext.featuresTimeoutMs = 40;
    const context = config.newContext().attributeValue("plan", "free");
    await context.build();
    expect(context.getString("kwong_pastry")).toBeUndefined();

    streams[0]!.features();
    expect(context.getString("kwong_pastry")).toBe("for free");
  });

  it.each<[string, (stream: Stream) => void]>([
    ["FeatureHub refuses the connection", (stream) => stream.send("failure", null)],
    ["the environment is stale", (stream) => stream.send("config", { "edge.stale": true })],
    ["the config is closed", () => config.forceClose()],
    ["the connection is closed", () => config.closeEdge()],
  ])("stops waiting when %s", async (_name, end) => {
    const build = config.newContext().attributeValue("plan", "free").build();
    expect(await finished(build)).toBe(false);

    end(streams[0]!);
    expect(await finished(build)).toBe(true);
  });

  it("does not start to wait when the connection is closed while the context is on its way", async () => {
    const build = config.newContext().attributeValue("plan", "free").build();
    await Promise.resolve();
    config.closeEdge();
    expect(await finished(build)).toBe(true);
    expect(streams).toEqual([]);
  });

  it("does not wait again once stopped for good", async () => {
    const context = config.newContext().attributeValue("plan", "free");
    const build = context.build();
    await finished(build);
    streams[0]!.send("failure", null);
    await build;

    expect(await finished(context.attributeValue("plan", "paid").build())).toBe(true);
  });
});
