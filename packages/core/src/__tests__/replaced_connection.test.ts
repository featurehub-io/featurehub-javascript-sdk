import { createServer, type Server, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  contextSha,
  type CryptoProvider,
  EdgeFeatureHubConfig,
  type EventSource,
  FeatureHubEventSourceClient,
  FeatureHubPollingClient,
  type FeatureState,
  FeatureValueType,
  PollingBase,
  webCryptoHexHash,
} from "../index";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean) => {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await wait(2);
  }
};
const pastry = (value: string, version = 1) =>
  ({
    id: "1",
    key: "kwong_pastry",
    version,
    type: FeatureValueType.String,
    value,
  }) as FeatureState;

let hash: CryptoProvider = webCryptoHexHash;
class TestPoller extends PollingBase {}

describe("requests to FeatureHub", () => {
  let server: Server;
  let url: string;
  let requests: Array<{ header: string | undefined; sha: string | null; res: ServerResponse }>;
  let config: EdgeFeatureHubConfig;
  const original = {
    polling: FeatureHubPollingClient.pollingClientProvider,
    source: FeatureHubEventSourceClient.eventSourceProvider,
    hash: FeatureHubEventSourceClient.contextHash,
  };

  const reply = (n: number, status: number, features: FeatureState[] = []) => {
    requests[n]!.res.statusCode = status;
    requests[n]!.res.end(status < 300 ? JSON.stringify([{ id: "e", features }]) : "");
  };

  beforeEach(async () => {
    requests = [];
    hash = webCryptoHexHash;
    server = createServer((req, res) => {
      requests.push({
        header: req.headers["x-featurehub"] as string | undefined,
        sha: new URL(req.url!, "http://x").searchParams.get("contextSha"),
        res,
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    FeatureHubPollingClient.pollingClientProvider = (options, u, frequency, callback) =>
      new (TestPoller as any)(u, frequency, hash, options, callback);
  });

  afterEach(async () => {
    config.forceClose();
    FeatureHubPollingClient.pollingClientProvider = original.polling;
    FeatureHubEventSourceClient.eventSourceProvider = original.source;
    FeatureHubEventSourceClient.contextHash = original.hash;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  // featurehub-protocol.yaml transport.one_connection.replaced
  describe("made by a connection that has been replaced", () => {
    const replace = async () => {
      config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
      config.restActive(60000);
      await config.newContext().build();
      await until(() => requests.length === 1);

      config.closeEdge();
      config.restPassive(60000);
      await config.newContext().build();
      await until(() => requests.length === 2);
    };

    it.each([
      ["after", ["new", "old"]],
      ["before", ["old", "new"]],
    ])("change nothing with features that come %s the new one's", async (_name, order) => {
      await replace();
      for (const which of order) {
        if (which === "old") {
          reply(0, 200, [pastry("from the old one", 9)]);
          await wait(30);
          expect(config.repository().feature("kwong_pastry").value).not.toBe("from the old one");
        } else {
          reply(1, 200, [pastry("from the new one")]);
          await until(() => config.isReady);
        }
      }
      expect(config.repository().feature("kwong_pastry").value).toBe("from the new one");
    });

    it.each([403, 236])("stop nothing with a %d", async (status) => {
      await replace();
      reply(0, status, [pastry("from the old one", 9)]);
      await wait(30);
      expect(config.connectionFailed).toBe(false);
      expect(config.environmentStale).toBe(false);

      reply(1, 200, [pastry("from the new one")]);
      await until(() => config.isReady);
      expect(config.repository().feature("kwong_pastry").value).toBe("from the new one");
    });

    it("are still used if nothing replaces it", async () => {
      config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
      config.restActive(60000);
      await config.newContext().build();
      await until(() => requests.length === 1);
      config.closeEdge();
      reply(0, 200, [pastry("the last one")]);
      await until(() => config.isReady);
      expect(config.repository().feature("kwong_pastry").value).toBe("the last one");
    });
  });

  // featurehub-protocol.yaml conformance first-request-has-context
  describe("made for a flag read while one user's context is changing", () => {
    const slow: CryptoProvider = async (algorithm, data) => {
      await wait(20);
      return webCryptoHexHash(algorithm, data);
    };

    it.each<[string, (c: EdgeFeatureHubConfig) => unknown]>([
      ["passive polling", (c) => c.restPassive(60000)],
      ["passive polling, once", (c) => c.restPassive(0)],
      ["active polling", (c) => c.restActive(60000)],
      ["streaming", (c) => c.streaming()],
    ])("have the context when %s", async (_name, mode) => {
      hash = slow;
      const listeners = new Map<string, (e: any) => void>();
      FeatureHubEventSourceClient.contextHash = slow;
      FeatureHubEventSourceClient.eventSourceProvider = (u, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        requests.push({
          header: headers["x-featurehub"],
          sha: new URL(u).searchParams.get("contextSha"),
          res: {
            end: (body: string) =>
              listeners.get("features")?.({
                data: JSON.stringify(JSON.parse(body)[0].features),
              }),
          } as unknown as ServerResponse,
        });
        return {
          addEventListener: (name: string, l: (e: any) => void) => listeners.set(name, l),
          close: () => {},
        } as unknown as EventSource;
      };

      config = new EdgeFeatureHubConfig(url, "default/ling");
      mode(config);
      const context = config.newContext().userKey("ling");

      for (const plan of ["free", "paid"]) {
        const before = requests.length;
        context.attributeValue("plan", plan);
        const read = async () => {
          void context.getString("kwong_pastry");
          void config.repository().feature("tofu").value;
          await wait(1);
        };
        await read();
        const built = context.build();
        for (let i = 0; i < 30; i++) await read();
        await until(() => requests.length > before);
        const header = `plan=${plan},userkey=ling`;
        const made = requests.slice(before);
        expect(made.map((r) => r.header)).toEqual([header]);
        expect(made[0]!.sha).toBe(await contextSha(header));
        reply(before, 200, [pastry(plan)]);
        await built;
        expect(context.getString("kwong_pastry")).toBe(plan);
      }
    });
  });
});
