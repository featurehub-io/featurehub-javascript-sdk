import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EdgeFeatureHubConfig, fhLog, type InternalFeatureRepository } from "../index";

// what the application supplied is closed once each, though one of them fails or closes the config itself

describe("closing a config", () => {
  const error = fhLog.error;
  let logged: unknown[];
  let unhandled: unknown[];
  const onUnhandled = (e: unknown) => unhandled.push(e);

  beforeEach(() => {
    logged = [];
    unhandled = [];
    fhLog.error = (...args: unknown[]) => logged.push(args[1]);
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    fhLog.error = error;
    process.off("unhandledRejection", onUnhandled);
  });

  /** two each of interceptors, stores and usage plugins, and a connection: each does this as it is closed */
  function supplied(close: (config: EdgeFeatureHubConfig) => unknown) {
    const config = new EdgeFeatureHubConfig("http://localhost:8085", "default/ling");
    const repository = config.repository() as InternalFeatureRepository;
    const closed: string[] = [];
    const closing = (name: string) => () => {
      closed.push(name);
      return close(config) as undefined;
    };
    config.edgeServiceProvider(() => ({
      contextChange: () => Promise.resolve(),
      clientEvaluated: () => false,
      requiresReplacementOnHeaderChange: () => false,
      close: closing("connection"),
      poll: () => Promise.resolve(),
    }));
    config.init();
    for (const n of [1, 2]) {
      repository.addValueInterceptor({
        matched: () => [false, undefined],
        close: closing(`interceptor ${n}`),
      });
      repository.registerRawUpdateFeatureListener({
        connected: true,
        processUpdates: () => {},
        processUpdate: () => {},
        deleteFeature: () => {},
        configChanged: () => {},
        close: closing(`store ${n}`),
      });
      config.addUsagePlugin({
        canSendAsync: true,
        defaultPluginAttributes: {},
        send: () => {},
        close: closing(`usage ${n}`),
      } as never);
    }
    return { config, closed };
  }
  const all = [
    "connection",
    "interceptor 1",
    "interceptor 2",
    "store 1",
    "store 2",
    "usage 1",
    "usage 2",
  ];
  const settled = () => new Promise((r) => setTimeout(r, 10));

  it.each<[string, () => unknown]>([
    [
      "throws",
      () => {
        throw new Error("char-siu");
      },
    ],
    ["fails later", () => Promise.reject(new Error("char-siu"))],
  ])("closes everything though each of them %s", async (_how, close) => {
    const { config, closed } = supplied(close);
    config.forceClose();
    await settled();
    expect(closed.sort()).toEqual(all);
    expect(config.isClosed).toBe(true);
    expect(logged).toHaveLength(all.length);
    expect(unhandled).toEqual([]);
  });

  it("closes each once though they close the config too", async () => {
    const { config, closed } = supplied((c) => c.forceClose());
    config.forceClose();
    await settled();
    expect(closed.sort()).toEqual(all);
    expect(logged).toEqual([]);
  });
});
