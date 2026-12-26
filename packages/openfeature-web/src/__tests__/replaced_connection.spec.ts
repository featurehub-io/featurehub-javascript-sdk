import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { OpenFeature } from "@openfeature/web-sdk";
import { EdgeFeatureHubConfig, FeatureValueType } from "featurehub-javascript-client-sdk";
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
