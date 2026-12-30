import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EdgeFeatureHubConfig, FeatureUpdater } from "../index";

// what a real server is sent by the updater (featurehub-protocol.yaml featurehub_edge.feature_updates.request)
describe("the feature updater's request", () => {
  let server: Server;
  let host: string;
  let requests: Array<IncomingMessage>;

  beforeEach(async () => {
    requests = [];
    server = createServer((req, res) => {
      requests.push(req);
      req.resume();
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  const lock = { lock: true };

  it.each([
    ["", ""],
    ["/edge/?tenant=omuco&z=a%2Fb&a=1", "?tenant=omuco&z=a%2Fb&a=1"],
    ["/edge?tenant=omuco&z=a%2Fb&a=1", "?tenant=omuco&z=a%2Fb&a=1"],
  ])("puts the query string of the host %j after the path", async (path, query) => {
    const updater = new FeatureUpdater(new EdgeFeatureHubConfig(host + path, "default/ling/orm*1"));
    expect(await updater.updateKey("kwong_pastry", lock)).toBe(true);
    const base = path === "" ? "" : "/edge";
    expect(requests[0]!.url).toBe(`${base}/features/default/ling/orm*1/kwong_pastry${query}`);
  });

  it("encodes the feature's key as one path segment", async () => {
    const updater = new FeatureUpdater(new EdgeFeatureHubConfig(host, "default/ling/orm*1"));
    await updater.updateKey("char-siu/tofu?", lock);
    expect(requests[0]!.url).toBe("/features/default/ling/orm*1/char-siu%2Ftofu%3F");
  });

  it("sends the extra headers, but never another content type", async () => {
    const config = new EdgeFeatureHubConfig(host, "default/ling/orm*1");
    config.headers({ "x-gateway": "chago", "Content-Type": "text/plain" });
    await new FeatureUpdater(config).updateKey("kwong_pastry", lock);
    expect(requests[0]!.headers["x-gateway"]).toBe("chago");
    expect(requests[0]!.headers["content-type"]).toBe("application/json");
  });
});
