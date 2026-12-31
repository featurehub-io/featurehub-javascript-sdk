import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { OpenFeature, ProviderEvents } from "@openfeature/server-sdk";
import {
  EdgeFeatureHubConfig,
  FeatureValueType,
  type InternalFeatureRepository,
  setTestPolling,
  SSEResultState,
} from "featurehub-javascript-node-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { FeatureHubProvider } from "../provider";

// featurehub-protocol.yaml transport.replaced_connection.carry_on, for a provider made before the replacement
let server: Server;
let requests: Array<{ header: string | undefined; streaming: boolean; res: ServerResponse }>;

beforeEach(async () => {
  requests = [];
  server = createServer((req, res) => {
    requests.push({
      header: req.headers["x-featurehub"] as string | undefined,
      streaming: req.url!.startsWith("/features/"),
      res,
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});

afterEach(async () => {
  setTestPolling(false);
  await OpenFeature.clearProviders();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const answer = async (n: number, value: string) => {
  await vi.waitFor(() => expect(requests.length).toBe(n));
  const { res, streaming } = requests[n - 1]!;
  const features = [
    { id: "1", key: "kwong_pastry", version: n, type: FeatureValueType.String, value },
  ];
  if (streaming) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: features\ndata: ${JSON.stringify(features)}\n\n`);
  } else {
    res.end(JSON.stringify([{ id: "e", features }]));
  }
};

it.each<[string, (c: EdgeFeatureHubConfig) => unknown]>([
  ["passive polling", (c) => c.restPassive(60000)],
  ["streaming", (c) => c.streaming()],
])("carries on with the connection that replaces its own, with %s", async (_name, mode) => {
  const { port } = server.address() as AddressInfo;
  let config!: EdgeFeatureHubConfig;
  const provider = new FeatureHubProvider({
    host: `http://127.0.0.1:${port}`,
    apiKey: "default/ling",
    configFactory: (o) => (config = new EdgeFeatureHubConfig(o.host, o.apiKey)),
    pollIntervalMs: 60000,
  });
  const free = { targetingKey: "ling", plan: "free" };
  OpenFeature.setContext(free);
  const started = OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  await answer(1, "first");
  await started;

  config.closeEdge();
  mode(config);
  const built = config.newContext().build();
  await answer(2, "second");
  await built;
  await vi.waitFor(() => expect(config.repository().feature("kwong_pastry").value).toBe("second"));
  expect(requests[1]!.header).toBe(requests[0]!.header);
  expect(await client.getStringValue("kwong_pastry", "none", free)).toBe("second");

  const paid = { targetingKey: "ling", plan: "paid" };
  const read = client.getStringValue("kwong_pastry", "none", paid);
  await answer(3, "third");
  expect(await read).toBe("third");
  await new Promise((r) => setTimeout(r, 30));
  expect(requests.length).toBe(3);
  expect(requests[2]!.header).toBe("plan=paid,userkey=ling");
});

it("starts afresh if its own had stopped for good", async () => {
  const { port } = server.address() as AddressInfo;
  let config!: EdgeFeatureHubConfig;
  const provider = new FeatureHubProvider({
    host: `http://127.0.0.1:${port}`,
    apiKey: "default/ling",
    configFactory: (o) => (config = new EdgeFeatureHubConfig(o.host, o.apiKey)),
    pollIntervalMs: 60000,
  });
  const free = { targetingKey: "ling", plan: "free" };
  const paid = { targetingKey: "ling", plan: "paid" };
  OpenFeature.setContext(free);
  const started = OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  await vi.waitFor(() => expect(requests.length).toBe(1));
  requests[0]!.res.statusCode = 236;
  await answer(1, "first");
  await started;
  await vi.waitFor(() => expect(client.providerStatus).toBe("STALE"));
  expect(await client.getStringValue("kwong_pastry", "none", paid)).toBe("none");

  config.closeEdge();
  void config.newContext().build();
  await vi.waitFor(() => expect(requests.length).toBe(2));
  expect(await client.getStringValue("kwong_pastry", "none", free)).toBe("first");
  await answer(2, "second");
  await vi.waitFor(() => expect(client.providerStatus).toBe("READY"));
  expect(await client.getStringValue("kwong_pastry", "none", free)).toBe("second");

  const read = client.getStringValue("kwong_pastry", "none", paid);
  await answer(3, "third");
  expect(await read).toBe("third");
  expect(requests[2]!.header).toBe("plan=paid,userkey=ling");
});

it.each(["default/ling", "default/ling*kwong"])(
  "asks again if its own was rejected and the first request of the new one fails, with %s",
  async (apiKey) => {
    setTestPolling(true);
    const { port } = server.address() as AddressInfo;
    let config!: EdgeFeatureHubConfig;
    const provider = new FeatureHubProvider({
      host: `http://127.0.0.1:${port}`,
      apiKey,
      configFactory: (o) => (config = new EdgeFeatureHubConfig(o.host, o.apiKey)),
      cacheTimeToLiveMs: 100,
      waitForReadyMs: 200,
    });
    const free = { targetingKey: "ling", plan: "free" };
    OpenFeature.setContext(free);
    await expect(OpenFeature.setProviderAndWait(provider)).rejects.toThrow(/did not become ready/);
    const client = OpenFeature.getClient();
    const first = requests.length;
    requests.forEach(({ res }) => res.writeHead(403).end());
    await vi.waitFor(() => expect(client.providerStatus).toBe("FATAL"));

    config.closeEdge();
    void config.newContext().build();
    await vi.waitFor(() => expect(requests.length).toBe(first + 1));
    // OpenFeature gives a fatal provider no reads, and with passive polling only a read asks again
    expect(client.providerStatus).toBe("ERROR");
    requests[first]!.res.writeHead(503).end();

    await vi.waitFor(
      async () => {
        expect(await client.getStringValue("kwong_pastry", "none", free)).toBe("none");
        expect(requests.length).toBe(first + 2);
      },
      { timeout: 4000 },
    );
    await answer(first + 2, "omu");
    await vi.waitFor(() => expect(client.providerStatus).toBe("READY"));
    expect(await client.getStringValue("kwong_pastry", "none", free)).toBe("omu");
  },
);

it("is READY again when catch-and-release was on as its own was rejected", async () => {
  const { port } = server.address() as AddressInfo;
  let config!: EdgeFeatureHubConfig;
  const provider = new FeatureHubProvider({
    host: `http://127.0.0.1:${port}`,
    apiKey: "default/ling*kwong",
    configFactory: (o) => (config = new EdgeFeatureHubConfig(o.host, o.apiKey)),
    pollIntervalMs: 60000,
  });
  const started = OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  await answer(1, "first");
  await started;
  config.repository().catchAndReleaseMode = true;

  config.closeEdge();
  void config.newContext().build();
  await vi.waitFor(() => expect(requests.length).toBe(2));
  requests[1]!.res.writeHead(403).end();
  await vi.waitFor(() => expect(client.providerStatus).toBe("STALE"));

  config.closeEdge();
  void config.newContext().build();
  await answer(3, "third");
  await vi.waitFor(() => expect(client.providerStatus).toBe("READY"));
  expect(await client.getStringValue("kwong_pastry", "none")).toBe("first");
  await config.repository().release();
  expect(await client.getStringValue("kwong_pastry", "none")).toBe("third");
});

it.each(["passive", "active"])(
  "asks for a changed plan though no features have come yet, with %s polling",
  async (mode) => {
    const { port } = server.address() as AddressInfo;
    const provider = new FeatureHubProvider({
      host: `http://127.0.0.1:${port}`,
      apiKey: "default/ling",
      waitForReadyMs: 500,
      configFactory: (o) => {
        const config = new EdgeFeatureHubConfig(o.host, o.apiKey);
        return mode === "passive" ? config.restPassive(60000) : config.restActive(60000);
      },
    });
    const free = { targetingKey: "ling", plan: "free" };
    const paid = { targetingKey: "ling", plan: "paid" };
    OpenFeature.setContext(free);
    const started = OpenFeature.setProviderAndWait(provider).catch(() => {});
    await vi.waitFor(() => expect(requests.length).toBe(1));
    requests[0]!.res.statusCode = 503;
    requests[0]!.res.end();
    await started;
    const client = OpenFeature.getClient();
    expect(client.providerStatus).toBe("ERROR");
    // for the plan that has been asked for: it does not wait for each flag while FeatureHub is down
    const at = Date.now();
    expect(await client.getStringValue("kwong_pastry", "none", free)).toBe("none");
    expect(Date.now() - at).toBeLessThan(300);

    const reads = [1, 2].map(() => client.getStringValue("kwong_pastry", "none", paid));
    await answer(2, "paid");
    expect(await Promise.all(reads)).toEqual(["paid", "paid"]);
    expect(requests.map((r) => r.header)).toEqual([
      "plan=free,userkey=ling",
      "plan=paid,userkey=ling",
    ]);
    expect(client.providerStatus).toBe("READY");
  },
);

it("gives a store's features once its rejected connection is replaced, and is READY with FeatureHub's", async () => {
  setTestPolling(true);
  const { port } = server.address() as AddressInfo;
  let config!: EdgeFeatureHubConfig;
  const provider = new FeatureHubProvider({
    host: `http://127.0.0.1:${port}`,
    apiKey: "default/ling*kwong",
    waitForReadyMs: 200,
    configFactory: (o) =>
      (config = new EdgeFeatureHubConfig(o.host, o.apiKey).restPassive(1) as any),
  });
  const client = OpenFeature.getClient();
  const errors: unknown[] = [];
  client.addHandler(ProviderEvents.Error, (e) => void errors.push(e?.["errorCode"]));
  const started = OpenFeature.setProviderAndWait(provider).catch(() => {});
  await vi.waitFor(() => expect(requests.length).toBe(1));
  requests[0]!.res.statusCode = 503;
  requests[0]!.res.end();
  await started;
  await vi.waitFor(() => {
    void client.getStringValue("kwong_pastry", "none"); // asks again
    expect(requests.length).toBe(2);
  });
  requests[1]!.res.statusCode = 403;
  requests[1]!.res.end();
  await vi.waitFor(() => expect(client.providerStatus).toBe("FATAL"));
  const stored = { id: "1", key: "kwong_pastry", version: 1, type: "STRING", value: "stored" };
  (config.repository() as InternalFeatureRepository).notify(
    SSEResultState.Features,
    [stored],
    "redis-store",
  );

  config.closeEdge();
  config.restPassive(60000);
  void config.newContext().build();
  await vi.waitFor(() => expect(client.providerStatus).toBe("ERROR"));
  expect(errors.at(-1)).toBe("GENERAL");
  expect(await client.getStringValue("kwong_pastry", "none")).toBe("stored");
  await answer(3, "new");
  await vi.waitFor(() => expect(client.providerStatus).toBe("READY"));
  expect(await client.getStringValue("kwong_pastry", "none")).toBe("new");
});
