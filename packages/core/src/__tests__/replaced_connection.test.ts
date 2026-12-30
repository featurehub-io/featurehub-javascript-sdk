import { createServer, type Server, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ClientEvalFeatureContext,
  contextSha,
  type CryptoProvider,
  EdgeFeatureHubConfig,
  type EventSource,
  FeatureHubEventSourceClient,
  FeatureHubPollingClient,
  type FeatureState,
  FeatureValueType,
  type InternalFeatureRepository,
  PollingBase,
  Readyness,
  SSEResultState,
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

  // featurehub-protocol.yaml transport.replaced_connection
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

    it("drop the 236 of an answer whose features make a listener replace it", async () => {
      config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
      config.restActive(60000);
      let replaced = false;
      config
        .repository()
        .feature("kwong_pastry")
        .addListener(() => {
          if (replaced) return;
          replaced = true;
          config.closeEdge();
          config.restPassive(60000);
          void config.newContext().build();
        });
      await config.newContext().build();
      await until(() => requests.length === 1);
      reply(0, 236, [pastry("from the old one")]);
      await until(() => requests.length === 2);
      await wait(30);
      expect(replaced).toBe(true);
      expect(config.environmentStale).toBe(false);

      reply(1, 200, [pastry("from the new one", 2)]);
      await until(() => config.repository().feature("kwong_pastry").value === "from the new one");
      expect(config.isReady).toBe(true);
    });

    it.each([
      ["when another connection replaces it", true, "first"],
      ["unless nothing replaces it", false, "held back"],
    ])("drop what catch-and-release held back, %s", async (_name, replaces, expected) => {
      config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
      config.restPassive(60000);
      await config.newContext().build();
      await until(() => requests.length === 1);
      reply(0, 200, [pastry("first")]);
      await until(() => config.isReady);
      const repository = config.repository() as InternalFeatureRepository;
      repository.catchAndReleaseMode = true;
      repository.notify(SSEResultState.Features, [pastry("held back", 2)], "polling");
      expect(repository.feature("kwong_pastry").value).toBe("first");

      config.closeEdge();
      if (replaces) {
        config.restActive(60000);
        await config.newContext().build();
        await until(() => requests.length === 2);
      }
      await repository.release();
      expect(repository.feature("kwong_pastry").value).toBe(expected);
      if (!replaces) return;

      reply(1, 200, [pastry("from the new one", 3)]);
      await wait(30);
      await repository.release();
      expect(repository.feature("kwong_pastry").value).toBe("from the new one");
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

  // featurehub-protocol.yaml transport.replaced_connection.carry_on
  describe("made once a connection has been replaced", () => {
    const start = async (key: string) => {
      config = new EdgeFeatureHubConfig(url, key);
      config.restActive(60000);
      const held = config.newContext().userKey("ling").attributeValue("plan", "free");
      const built = held.build();
      await until(() => requests.length === 1);
      reply(0, 200, [pastry("first")]);
      await built;
      await until(() => config.isReady);
      return held;
    };
    const header = (plan: string) => `plan=${plan},userkey=ling`;

    it.each<[string, (c: EdgeFeatureHubConfig) => unknown]>([
      ["passive", (c) => c.restPassive(60000)],
      ["active", (c) => c.restActive(60000)],
    ])("has the user's context, with %s polling", async (_name, mode) => {
      const held = await start("default/ling");
      config.closeEdge();
      expect(config.edgeConnected).toBe(false);
      mode(config);

      const built = config.newContext().build();
      await until(() => requests.length === 2);
      expect(config.edgeConnected).toBe(true);
      expect(requests[1]!.header).toBe(header("free"));
      expect(requests[1]!.sha).toBe(await contextSha(header("free")));
      reply(1, 200, [pastry("second", 2)]);
      await built;
      expect(held.getString("kwong_pastry")).toBe("second");

      // the context the application already had goes on with the new connection
      const changed = held.attributeValue("plan", "paid").build();
      await until(() => requests.length === 3);
      expect(requests[2]!.header).toBe(header("paid"));
      reply(2, 200, [pastry("third", 3)]);
      await changed;
      expect(held.getString("kwong_pastry")).toBe("third");
      await wait(30);
      expect(requests.length).toBe(3);
    });

    it("has a change made while there was no connection", async () => {
      const held = await start("default/ling");
      config.closeEdge();
      held.attributeValue("plan", "paid");
      const built = config.newContext().build();
      await until(() => requests.length === 2);
      expect(requests[1]!.header).toBe(header("paid"));
      reply(1, 200, [pastry("for paid")]);
      await built;
      expect(held.getString("kwong_pastry")).toBe("for paid");
    });

    it("is Stale, not Ready, if the first request for that change fails", async () => {
      const held = await start("default/ling");
      config.closeEdge();
      held.attributeValue("plan", "paid");
      config.restPassive(60000);
      const built = config
        .newContext()
        .build()
        .catch(() => {});
      await until(() => requests.length === 2);
      expect(requests[1]!.header).toBe(header("paid"));
      reply(1, 500);
      await wait(50);
      expect(config.readiness).toBe(Readyness.Stale);
      config.close();
      await built;
    });

    it.each(["default/ling", "default/ling*kwong"])(
      "is made for a flag read through a context from before, with the key %s",
      async (key) => {
        const held = await start(key);
        const now = vi.spyOn(Date, "now");
        try {
          config.closeEdge();
          config.restPassive(60000);
          const built = config.newContext().build();
          await until(() => requests.length === 2);
          reply(1, 200, [pastry("second", 2)]);
          await built;
          await until(() => held.getString("kwong_pastry") === "second");
          await wait(20);
          expect(requests.length).toBe(2);

          const later = performance.timeOrigin + performance.now() + 61000;
          now.mockImplementation(() => later);
          expect(held.getString("kwong_pastry")).toBe("second");
          await vi.waitFor(() => expect(requests.length).toBe(3));
          expect(requests[2]!.header).toBe(key.includes("*") ? undefined : header("free"));
          reply(2, 200, [pastry("third", 3)]);
          await vi.waitFor(() => expect(held.getString("kwong_pastry")).toBe("third"));
          expect(requests.length).toBe(3);
        } finally {
          now.mockRestore();
        }
      },
    );

    it("is the one a client-evaluated context from before uses", async () => {
      const held = (await start("default/ling*kwong")) as ClientEvalFeatureContext;
      const before = held.edgeService();
      config.closeEdge();
      config.restPassive(60000);
      const fresh = config.newContext() as ClientEvalFeatureContext;
      expect(held.edgeService()).toBe(fresh.edgeService());
      expect(held.edgeService()).not.toBe(before);
    });

    it("is not made by reading a flag from the config, only by a new context", async () => {
      const held = await start("default/ling");
      config.closeEdge();
      expect(config.feature("kwong_pastry").value).toBe("first");
      const changed = held.attributeValue("plan", "paid").build();
      await until(() => requests.length === 2);
      reply(1, 200, [pastry("for paid")]);
      await changed;
      // the closed connection's one request
      expect(config.edgeConnected).toBe(false);
      expect(held.getString("kwong_pastry")).toBe("for paid");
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
