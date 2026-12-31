import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { OpenFeature, ProviderEvents } from "@openfeature/web-sdk";
import {
  EdgeFeatureHubConfig,
  FeatureValueType,
  type InternalFeatureRepository,
  SSEResultState,
} from "featurehub-javascript-client-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { FeatureHubWebProvider } from "../provider";

// featurehub-protocol.yaml transport.replaced_connection.carry_on, for a provider made before the replacement
let server: Server;
let requests: Array<{ header: string | undefined; res: ServerResponse }>;

beforeEach(async () => {
  requests = [];
  vi.stubGlobal("window", {});
  server = createServer((req, res) => {
    requests.push({ header: req.headers["x-featurehub"] as string | undefined, res });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});

afterEach(async () => {
  await OpenFeature.clearProviders();
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const answer = async (n: number, value: string) => {
  await vi.waitFor(() => expect(requests.length).toBe(n));
  requests[n - 1]!.res.end(
    JSON.stringify([
      {
        id: "e",
        features: [
          { id: "1", key: "kwong_pastry", version: n, type: FeatureValueType.String, value },
        ],
      },
    ]),
  );
};

it("carries on with the connection that replaces its own", async () => {
  const { port } = server.address() as AddressInfo;
  let config!: EdgeFeatureHubConfig;
  const provider = new FeatureHubWebProvider({
    host: `http://127.0.0.1:${port}`,
    apiKey: "default/ling",
    configFactory: (o) => (config = new EdgeFeatureHubConfig(o.host, o.apiKey)),
    pollIntervalMs: 60000,
  });
  const free = { targetingKey: "ling", plan: "free" };
  await OpenFeature.setContext(free);
  const started = OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  await answer(1, "first");
  await started;

  config.closeEdge();
  config.restPassive(60000);
  const built = config.newContext().build();
  await answer(2, "second");
  await built;
  expect(requests[1]!.header).toBe(requests[0]!.header);
  expect(client.getStringValue("kwong_pastry", "none")).toBe("second");

  const paid = { targetingKey: "ling", plan: "paid" };
  const changed = OpenFeature.setContext(paid);
  await answer(3, "third");
  await changed;
  expect(client.getStringValue("kwong_pastry", "none")).toBe("third");
  await new Promise((r) => setTimeout(r, 30));
  expect(requests.length).toBe(3);
  expect(requests[2]!.header).toBe("plan=paid,userkey=ling");
});

it("starts afresh if its own had stopped for good, for the plan the user has by then", async () => {
  const { port } = server.address() as AddressInfo;
  let config!: EdgeFeatureHubConfig;
  const provider = new FeatureHubWebProvider({
    host: `http://127.0.0.1:${port}`,
    apiKey: "default/ling",
    configFactory: (o) => (config = new EdgeFeatureHubConfig(o.host, o.apiKey)),
    pollIntervalMs: 60000,
  });
  await OpenFeature.setContext({ targetingKey: "ling", plan: "free" });
  const started = OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  await vi.waitFor(() => expect(requests.length).toBe(1));
  requests[0]!.res.statusCode = 236;
  await answer(1, "free");
  await started;
  await vi.waitFor(() => expect(client.providerStatus).toBe("STALE"));

  await OpenFeature.setContext({ targetingKey: "ling", plan: "paid" });
  expect(client.getStringValue("kwong_pastry", "none")).toBe("none");
  await vi.waitFor(() => expect(client.providerStatus).toBe("STALE"));
  const told: string[] = [];
  client.addHandler(ProviderEvents.Ready, () => void told.push("ready"));
  client.addHandler(ProviderEvents.Error, () => void told.push("error"));

  config.closeEdge();
  void config.newContext().build();
  await answer(2, "paid");
  await vi.waitFor(() => expect(client.providerStatus).toBe("READY"));
  expect(requests[1]!.header).toBe("plan=paid,userkey=ling");
  expect(client.getStringValue("kwong_pastry", "none")).toBe("paid");
  expect(told).toEqual(["ready"]);
});

it("keeps the features held if the plan changes and goes back while its own is stopped", async () => {
  const { port } = server.address() as AddressInfo;
  let config!: EdgeFeatureHubConfig;
  const provider = new FeatureHubWebProvider({
    host: `http://127.0.0.1:${port}`,
    apiKey: "default/ling",
    configFactory: (o) => (config = new EdgeFeatureHubConfig(o.host, o.apiKey)),
    pollIntervalMs: 60000,
  });
  const free = { targetingKey: "ling", plan: "free" };
  await OpenFeature.setContext(free);
  const started = OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  await vi.waitFor(() => expect(requests.length).toBe(1));
  requests[0]!.res.statusCode = 236;
  await answer(1, "free");
  await started;
  await vi.waitFor(() => expect(client.providerStatus).toBe("STALE"));

  await OpenFeature.setContext({ targetingKey: "ling", plan: "paid" });
  await OpenFeature.setContext(free);
  expect(client.getStringValue("kwong_pastry", "none")).toBe("free");

  config.closeEdge();
  void config.newContext().build();
  await vi.waitFor(() => expect(requests.length).toBe(2));
  expect(client.getStringValue("kwong_pastry", "none")).toBe("free");
  expect(requests[1]!.header).toBe(requests[0]!.header);
  await answer(2, "free again");
  await vi.waitFor(() => expect(client.getStringValue("kwong_pastry", "none")).toBe("free again"));
  await vi.waitFor(() => expect(client.providerStatus).toBe("READY"));
});

it("asks again for a context given again, if only a store has brought features for it", async () => {
  const { port } = server.address() as AddressInfo;
  let config!: EdgeFeatureHubConfig;
  const provider = new FeatureHubWebProvider({
    host: `http://127.0.0.1:${port}`,
    apiKey: "default/ling",
    configFactory: (o) => (config = new EdgeFeatureHubConfig(o.host, o.apiKey)),
    pollIntervalMs: 0,
  });
  const free = { targetingKey: "ling", plan: "free" };
  await OpenFeature.setContext(free);
  const started = OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  await vi.waitFor(() => expect(requests.length).toBe(1));
  const stored = { id: "1", key: "kwong_pastry", version: 1, type: "STRING", value: "stored" };
  (config.repository() as InternalFeatureRepository).notify(
    SSEResultState.Features,
    [stored],
    "local-storage-store",
  );
  requests[0]!.res.statusCode = 503;
  requests[0]!.res.end();
  await started;
  await new Promise((r) => setTimeout(r, 30));
  expect(client.providerStatus).toBe("READY");

  await OpenFeature.setContext({ ...free }); // it does not wait, as the store's are this context's
  expect(client.providerStatus).toBe("READY");
  expect(client.getStringValue("kwong_pastry", "none")).toBe("stored");
  await answer(2, "from FeatureHub");
  expect(requests[1]!.header).toBe(requests[0]!.header);
  await vi.waitFor(() =>
    expect(client.getStringValue("kwong_pastry", "none")).toBe("from FeatureHub"),
  );

  await OpenFeature.setContext({ ...free });
  await new Promise((r) => setTimeout(r, 30));
  expect(requests.length).toBe(2); // it has answered
});

// featurehub-protocol.yaml providers.initialisation.store_has_features
it("is ready with a store's features if the application's own connection fails as it starts", async () => {
  const pastry = (version: number, value: string) => [
    { id: "1", key: "kwong_pastry", version, type: "STRING", value },
  ];
  let repository!: InternalFeatureRepository;
  let broken = true;
  let told = 0;
  const provider = new FeatureHubWebProvider({
    host: "http://omu.example.com",
    apiKey: "default/ling",
    waitForReadyMs: 500,
    configFactory: (o) => {
      const config = new EdgeFeatureHubConfig(o.host, o.apiKey);
      repository = config.repository() as InternalFeatureRepository;
      // a store loads the features of a context once it is told of it
      repository.registerRawUpdateFeatureListener({
        connected: true,
        contextChanged: async () => {
          await new Promise((r) => setTimeout(r, 5));
          repository.notify(SSEResultState.Features, pastry(1, "stored"), "local-session-store");
        },
        processUpdate: () => {},
        processUpdates: () => {},
        deleteFeature: () => {},
        configChanged: () => {},
        close: () => {},
      });
      config.edgeServiceProvider(() => ({
        contextChange: async () => {
          told++;
          if (broken) throw new Error("chago");
          repository.notify(SSEResultState.Features, pastry(2, "from FeatureHub"), "omu");
        },
        clientEvaluated: () => false,
        requiresReplacementOnHeaderChange: () => false,
        close: () => {},
        poll: async () => {},
      }));
      return config;
    },
  });
  const free = { targetingKey: "ling", plan: "free" };
  await OpenFeature.setContext(free);
  await OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  expect(client.providerStatus).toBe("READY");
  expect(client.getStringValue("kwong_pastry", "none")).toBe("stored");
  expect(told).toBe(1);

  broken = false;
  await OpenFeature.setContext({ ...free });
  await vi.waitFor(() =>
    expect(client.getStringValue("kwong_pastry", "none")).toBe("from FeatureHub"),
  );
  expect(told).toBe(2);
  expect(client.providerStatus).toBe("READY");

  await OpenFeature.setContext({ ...free });
  await new Promise((r) => setTimeout(r, 30));
  expect(told).toBe(2); // it has answered
});

it.each([
  ["still worked", false],
  ["had stopped", true],
])(
  "asks again for a context given again, if the connection that replaced one that %s has not answered",
  async (_how, stops) => {
    const { port } = server.address() as AddressInfo;
    let config!: EdgeFeatureHubConfig;
    const provider = new FeatureHubWebProvider({
      host: `http://127.0.0.1:${port}`,
      apiKey: "default/ling",
      configFactory: (o) => (config = new EdgeFeatureHubConfig(o.host, o.apiKey)),
      pollIntervalMs: 0,
    });
    const free = { targetingKey: "ling", plan: "free" };
    await OpenFeature.setContext(free);
    const started = OpenFeature.setProviderAndWait(provider);
    const client = OpenFeature.getClient();
    await answer(1, "first");
    await started;
    if (stops) {
      (config.repository() as InternalFeatureRepository).notify(
        SSEResultState.Failure,
        null,
        "omu",
      );
    }

    config.closeEdge();
    const built = config.newContext().build();
    await vi.waitFor(() => expect(requests.length).toBe(2));
    requests[1]!.res.statusCode = 503;
    requests[1]!.res.end();
    await built;
    expect(client.getStringValue("kwong_pastry", "none")).toBe("first");

    await OpenFeature.setContext({ ...free });
    await answer(3, "third");
    await vi.waitFor(() => expect(client.getStringValue("kwong_pastry", "none")).toBe("third"));

    await OpenFeature.setContext({ ...free });
    await new Promise((r) => setTimeout(r, 30));
    expect(requests.length).toBe(3); // it has answered
  },
);
