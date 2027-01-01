import { createServer, type Server, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ClientEvalFeatureContext,
  type ConnectionEvent,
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

  // featurehub-protocol.yaml conformance passive-read-as-a-request-ends
  it.each([60000, 0])("are not made by a read just as one ends (interval %d)", async (interval) => {
    config = new EdgeFeatureHubConfig(url, "default/ling");
    config.restPassive(interval);
    const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
    let reading = true;
    const reads = (async () => {
      while (reading) {
        for (let i = 0; i < 100; i++) {
          context.feature("kwong_pastry").getString();
          await Promise.resolve();
        }
        await new Promise((r) => setImmediate(r));
      }
    })();
    try {
      for (const [n, plan] of ["free", "paid"].entries()) {
        void context.attributeValue("plan", [plan]).build();
        await until(() => requests.length === n + 1);
        reply(n, 200, [pastry(plan)]);
        await until(() => config.isReady);
        await wait(50);
        expect(requests.length).toBe(n + 1);
      }
    } finally {
      reading = false;
      await reads;
    }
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

    describe("that had stopped for good", () => {
      const start = async (key: string, status: number, featuresFirst: boolean) => {
        config = new EdgeFeatureHubConfig(url, key);
        config.restPassive(0);
        const readiness: Readyness[] = [];
        const events: ConnectionEvent[] = [];
        config.addReadinessListener((r) => readiness.push(r));
        config.addConnectionEventListener((e) => events.push(e));
        const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
        void context.build();
        await until(() => requests.length === 1);
        if (featuresFirst) {
          reply(0, 200, [pastry("first")]);
          await until(() => config.isReady);
          await reconnect(2);
        }
        reply(requests.length - 1, status, [pastry("last", 2)]);
        await until(() => events.length === 1);
        return { context, readiness, events };
      };
      const reconnect = async (count: number) => {
        config.closeEdge();
        config.restPassive(60000);
        void config.newContext().build();
        await until(() => requests.length === count);
      };

      it.each([
        ["default/ling*kwong", 403],
        ["default/ling*kwong", 236],
        ["default/ling", 403],
        ["default/ling", 236],
      ])("start afresh after features, with %s and a %d", async (key, status) => {
        const { context, readiness, events } = await start(key, status, true);
        expect(config.readiness).toBe(Readyness.Stale);
        const held = status === 236 ? "last" : "first";

        await reconnect(3);
        expect(config.connectionFailed || config.environmentStale).toBe(false);
        expect(config.readiness).toBe(Readyness.Stale);
        expect(config.repository().feature("kwong_pastry").value).toBe(held);

        reply(2, 200, [pastry("from the new one", 3)]);
        await until(() => config.isReady);
        expect(readiness.slice(-2)).toEqual([Readyness.Stale, Readyness.Ready]);
        expect(config.repository().feature("kwong_pastry").value).toBe("from the new one");

        if (!config.clientEvaluated()) {
          void context.attributeValue("plan", ["paid"]).build();
          await until(() => requests.length === 4);
          expect(requests[3]!.header).toBe("plan=paid,userkey=ling");
          reply(3, 200, [pastry("paid", 3)]);
          await until(() => config.isReady);
        }

        // the listeners are told again
        await reconnect(requests.length + 1);
        reply(requests.length - 1, 403);
        await until(() => events.length === 2);
        expect(config.readiness).toBe(Readyness.Stale);
      });

      it("start afresh before any features", async () => {
        const { readiness } = await start("default/ling*kwong", 403, false);
        expect(config.readiness).toBe(Readyness.Failed);
        await reconnect(2);
        expect(config.readiness).toBe(Readyness.NotReady);
        const ready = config.waitForReady(2000);
        reply(1, 200, [pastry("from the new one")]);
        expect(await ready).toBe(Readyness.Ready);
        expect(readiness.slice(-3)).toEqual([
          Readyness.Failed,
          Readyness.NotReady,
          Readyness.Ready,
        ]);
      });

      it("start afresh when catch-and-release holds the features back", async () => {
        await start("default/ling*kwong", 403, true);
        config.repository().catchAndReleaseMode = true;
        await reconnect(3);
        reply(2, 200, [pastry("from the new one", 3)]);
        await until(() => config.isReady);
        expect(config.repository().feature("kwong_pastry").value).toBe("first");
      });

      it("are asked for again by a read, with passive polling", async () => {
        await start("default/ling*kwong", 403, true);
        await reconnect(3);
        reply(2, 200, [pastry("from the new one", 3)]);
        await until(() => config.isReady);
        const later = Date.now() + 60001;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => later);
        try {
          config.newContext().feature("kwong_pastry").getString();
          await wait(50);
          expect(requests.length).toBe(4);
        } finally {
          clock.mockRestore();
        }
      });

      it.each(["connection", "readiness"])(
        "are not told to the listeners after a %s listener that replaces it",
        async (kind) => {
          config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
          config.restPassive(0);
          let replaced = false;
          const replace = () => {
            if (replaced || !(config.connectionFailed || config.readiness === Readyness.Failed))
              return;
            replaced = true;
            config.closeEdge();
            void config.newContext().build();
          };
          if (kind === "connection") config.addConnectionEventListener(replace);
          else config.addReadinessListener(replace);
          const events: ConnectionEvent[] = [];
          const readiness: Readyness[] = [];
          config.addConnectionEventListener((e) => events.push(e));
          config.addReadinessListener((r) => readiness.push(r));

          await config.newContext().build();
          await until(() => requests.length === 1);
          reply(0, 403);
          await until(() => requests.length === 2);
          await wait(20);
          expect(events).toEqual([]);
          expect(readiness.at(-1)).toBe(Readyness.NotReady);
          if (kind === "readiness") {
            expect(readiness).toEqual([Readyness.NotReady, Readyness.NotReady]);
          }

          reply(1, 403);
          await until(() => events.length > 0);
          await wait(20);
          expect(events.length).toBe(1);
        },
      );
    });

    it.each([true, false])(
      "are not wanted if the new one reports that it has failed as it is made (features first: %s)",
      async (featuresFirst) => {
        config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
        const repository = config.repository() as InternalFeatureRepository;
        const edge = {
          contextChange: () => Promise.resolve(),
          clientEvaluated: () => true,
          requiresReplacementOnHeaderChange: () => false,
          close: () => {},
          poll: () => Promise.resolve(),
        };
        config.edgeServiceProvider(() => {
          repository.notify(SSEResultState.Failure, null, "omu");
          return { ...edge };
        });
        const events: ConnectionEvent[] = [];
        config.addConnectionEventListener((e) => events.push(e));
        if (featuresFirst) repository.notify(SSEResultState.Features, [pastry("held")], "omu");
        for (let made = 1; made < 3; made++) {
          void config.newContext().build();
          expect(config.connectionFailed).toBe(true);
          expect(config.readiness).toBe(featuresFirst ? Readyness.Stale : Readyness.Failed);
          expect(events.length).toBe(made);
          config.closeEdge();
        }
      },
    );

    describe("whose application's own replacement", () => {
      let repository: InternalFeatureRepository;
      const edge = (extra = {}) => ({
        contextChange: () => Promise.resolve(),
        clientEvaluated: () => true,
        requiresReplacementOnHeaderChange: () => false,
        close: vi.fn(),
        poll: vi.fn(() => Promise.resolve()),
        ...extra,
      });
      beforeEach(() => {
        config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
        repository = config.repository() as InternalFeatureRepository;
      });

      it.each([true, false])(
        "brings features and then cannot be made is still stopped (features first: %s)",
        (featuresFirst) => {
          config.edgeServiceProvider(() => edge());
          void config.newContext().build();
          if (featuresFirst) repository.notify(SSEResultState.Features, [pastry("held")], "omu");
          repository.notify(SSEResultState.Failure, null, "omu");
          const readiness: Readyness[] = [];
          config.addReadinessListener((r) => readiness.push(r));
          config.closeEdge();
          config.edgeServiceProvider(() => {
            repository.notify(SSEResultState.Features, [pastry("new", 2)], "omu");
            throw new Error("chago");
          });
          expect(() => config.newContext()).toThrow("chago");
          expect(config.connectionFailed).toBe(true);
          expect(config.readiness).toBe(Readyness.Stale);
          expect(readiness.at(-1)).toBe(Readyness.Stale);
        },
      );

      it.each([true, false])(
        "is replaced by a listener as it is made is not kept (the same one again: %s)",
        (same) => {
          const made: Array<ReturnType<typeof edge>> = [];
          const only = edge();
          let calls = 0;
          config.edgeServiceProvider(() => {
            const service = same ? only : edge();
            if (++calls === 1) repository.notify(SSEResultState.Failure, null, "omu");
            made.push(service);
            return service;
          });
          let replaced = false;
          config.addConnectionEventListener(() => {
            if (replaced) return;
            replaced = true;
            config.closeEdge();
            void config.newContext().build();
          });
          const context = config.newContext();
          expect(made.length).toBe(2); // the listener's is finished first
          expect(config.connectionFailed).toBe(false);
          expect(made[0]!.close).not.toHaveBeenCalled();
          if (!same) expect(made[1]!.close).toHaveBeenCalledOnce();
          made.forEach((m) => m.poll.mockClear());
          config.edgePollFromUsage();
          expect(made[0]!.poll.mock.calls.length).toBe(1);
          if (!same) expect(made[1]!.poll).not.toHaveBeenCalled();
          expect(context).toBeDefined();
        },
      );

      it.each([true, false])(
        "comes after a store has brought features, so it is Stale (it can be made: %s)",
        (canBeMade) => {
          config.edgeServiceProvider(() => edge());
          void config.newContext().build();
          const readiness: Readyness[] = [];
          config.addReadinessListener((r) => readiness.push(r));
          repository.notify(SSEResultState.Failure, null, "omu");
          repository.notify(SSEResultState.Features, [pastry("stored")], "redis-store");
          expect(config.readiness).toBe(Readyness.Failed);
          config.closeEdge();
          if (!canBeMade) {
            config.edgeServiceProvider(() => {
              throw new Error("chago");
            });
            expect(() => config.newContext()).toThrow("chago");
            expect(config.readiness).toBe(Readyness.Failed);
            return;
          }
          void config.newContext().build();
          expect(config.readiness).toBe(Readyness.Stale);
          expect(readiness.at(-1)).toBe(Readyness.Stale);
          expect(repository.feature("kwong_pastry").value).toBe("stored");
          repository.notify(SSEResultState.Features, [pastry("new", 2)], "omu");
          expect(readiness.at(-1)).toBe(Readyness.Ready);
        },
      );

      it.each([true, false])(
        "is itself replaced before its first features are released is Stale again (released: %s)",
        async (released) => {
          config.edgeServiceProvider(() => edge());
          void config.newContext().build();
          repository.notify(SSEResultState.Features, [pastry("held")], "omu");
          repository.notify(SSEResultState.Failure, null, "omu");
          repository.catchAndReleaseMode = true;
          const readiness: Readyness[] = [];
          config.addReadinessListener((r) => readiness.push(r));
          const replace = () => {
            config.closeEdge();
            void config.newContext().build();
          };
          replace();
          repository.notify(SSEResultState.Features, [pastry("new", 2)], "omu");
          expect(config.readiness).toBe(Readyness.Ready);
          if (released) await repository.release();

          replace();
          // what is held is from before the first one stopped, unless it was released
          const expected = released ? Readyness.Ready : Readyness.Stale;
          expect(config.readiness).toBe(expected);
          expect(readiness.at(-1)).toBe(expected);
          repository.notify(SSEResultState.Features, [pastry("newest", 3)], "omu");
          expect(readiness.at(-1)).toBe(Readyness.Ready);
        },
      );

      it("stays Ready if a listener told of its held back features released them", () => {
        config.edgeServiceProvider(() => edge());
        void config.newContext().build();
        repository.notify(SSEResultState.Features, [pastry("held")], "omu");
        repository.notify(SSEResultState.Failure, null, "omu");
        repository.catchAndReleaseMode = true;
        const replace = () => {
          config.closeEdge();
          void config.newContext().build();
        };
        replace();
        repository.addPostLoadNewFeatureStateAvailableListener(() => void repository.release());
        repository.notify(SSEResultState.Features, [pastry("new", 2)], "omu");
        expect(repository.feature("kwong_pastry").value).toBe("new");
        replace();
        expect(config.readiness).toBe(Readyness.Ready);
      });

      it("tells readiness listeners it is Stale, though a listener replaced it as it was made", () => {
        let making: (() => void) | undefined;
        config.edgeServiceProvider(() => {
          const report = making;
          making = undefined;
          report?.();
          return edge();
        });
        void config.newContext().build();
        const readiness: Readyness[] = [];
        config.addReadinessListener((r) => readiness.push(r));
        repository.notify(SSEResultState.Failure, null, "omu");
        repository.notify(SSEResultState.Features, [pastry("stored")], "redis-store");
        config.closeEdge();
        readiness.length = 0;
        making = () => repository.notify(SSEResultState.Feature, pastry("new", 2), "omu");
        let replaced = false;
        repository.feature("kwong_pastry").addListener(() => {
          if (replaced) return;
          replaced = true;
          config.closeEdge();
          void config.newContext().build();
        });
        void config.newContext().build();
        expect(replaced).toBe(true);
        expect(config.readiness).toBe(Readyness.Stale);
        expect(readiness).toEqual([Readyness.Stale]);
      });

      it("is used, with what it reported, if a listener made another and closed that one", () => {
        let calls = 0;
        const made: Array<ReturnType<typeof edge>> = [];
        config.edgeServiceProvider(() => {
          const service = edge();
          if (++calls === 1) {
            repository.notify(SSEResultState.Failure, null, "omu");
            repository.notify(SSEResultState.Features, [pastry("new")], "omu");
          }
          made.push(service);
          return service;
        });
        let replaced = false;
        config.addConnectionEventListener(() => {
          if (replaced) return;
          replaced = true;
          config.closeEdge();
          void config.newContext().build();
          config.closeEdge();
        });
        void config.newContext().build();
        expect(made.length).toBe(2);
        expect(made[1]!.close).not.toHaveBeenCalled();
        expect(repository.feature("kwong_pastry").value).toBe("new");
        expect(config.readiness).toBe(Readyness.Ready);
        expect(repository.contextAnswered).toBe(true);
      });

      it("is replaced by a listener told of its held back features is not Ready", () => {
        config.edgeServiceProvider(() => edge());
        void config.newContext().build();
        repository.notify(SSEResultState.Features, [pastry("held")], "omu");
        repository.notify(SSEResultState.Failure, null, "omu");
        repository.catchAndReleaseMode = true;
        const replace = () => {
          config.closeEdge();
          void config.newContext().build();
        };
        replace();
        repository.addPostLoadNewFeatureStateAvailableListener(replace);
        repository.notify(SSEResultState.Features, [pastry("new", 2)], "omu");
        expect(config.readiness).toBe(Readyness.Stale);
      });
    });

    it("leave everything as it was if the new one cannot be made", async () => {
      config = new EdgeFeatureHubConfig(url, "default/ling*kwong");
      config.restPassive(0);
      const readiness: Readyness[] = [];
      config.addReadinessListener((r) => readiness.push(r));
      await config.newContext().build();
      await until(() => requests.length === 1);
      reply(0, 403);
      await until(() => config.connectionFailed);
      const told = readiness.length;
      config.closeEdge();
      config.edgeServiceProvider(() => {
        throw new Error("chago");
      });
      expect(() => config.newContext()).toThrow("chago");
      expect(config.connectionFailed).toBe(true);
      expect(config.readiness).toBe(Readyness.Failed);
      expect(readiness.length).toBe(told);
    });

    it.each([true, false])(
      "follow the one a listener makes when told NotReady, or none (it makes one: %s)",
      async (makes) => {
        config = new EdgeFeatureHubConfig(url, "default/ling");
        config.restPassive(0);
        const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
        void context.build();
        await until(() => requests.length === 1);
        reply(0, 403);
        await until(() => config.readiness === Readyness.Failed);
        let replaced = false;
        config.addReadinessListener((r) => {
          if (replaced || r !== Readyness.NotReady) return;
          replaced = true;
          config.closeEdge();
          if (makes) void config.newContext().build();
        });
        config.closeEdge();
        void config.newContext().build();
        expect(replaced).toBe(true);
        expect(config.edgeConnected).toBe(makes);
        if (!makes) void config.newContext().build();
        await until(() => requests.length > 1);
        await wait(30);
        requests.slice(1).forEach((_r, i) => reply(i + 1, 200, [pastry("free")]));
        await until(() => config.isReady);

        const before = requests.length;
        void context.attributeValue("plan", ["paid"]).build();
        await until(() => requests.length > before);
        expect(requests.at(-1)!.header).toBe("plan=paid,userkey=ling");
        reply(before, 200, [pastry("paid", 2)]);
        await until(() => config.isReady);
        expect(config.repository().feature("kwong_pastry").value).toBe("paid");
      },
    );

    it("are used if the application's provider gives the same one again", async () => {
      config = new EdgeFeatureHubConfig(url, "default/ling");
      const repository = config.repository() as InternalFeatureRepository;
      let closed = false;
      const same = {
        contextChange: () => Promise.resolve(void (closed = false)),
        clientEvaluated: () => false,
        requiresReplacementOnHeaderChange: () => false,
        close: () => void (closed = true),
        replaced: () => void (closed = true),
        poll: () => Promise.resolve(),
      };
      const send = (features: FeatureState[]) => {
        if (!closed) repository.notify(SSEResultState.Features, features, "omu");
      };
      // it opens as it is made, before it is told of the context
      config.edgeServiceProvider(() => {
        closed = false;
        return same;
      });
      const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
      void context.build();
      send([pastry("free")]);
      expect(repository.feature("kwong_pastry").value).toBe("free");

      const replaced = vi.spyOn(same, "replaced");
      config.closeEdge();
      void config.newContext().attributeValue("plan", ["paid"]).build();
      await wait(10);
      send([pastry("paid")]);
      expect(replaced).not.toHaveBeenCalled();
      expect(repository.feature("kwong_pastry").value).toBe("paid");
    });

    it("tells an application's own connection the same context again only until it has answered", async () => {
      config = new EdgeFeatureHubConfig(url, "default/ling");
      const repository = config.repository() as InternalFeatureRepository;
      const told: string[] = [];
      const edge = () => ({
        contextChange: (header: string) => {
          told.push(header);
          return told.length === 1 ? Promise.reject(new Error("chago")) : Promise.resolve();
        },
        clientEvaluated: () => false,
        requiresReplacementOnHeaderChange: () => false,
        close: () => {},
        poll: () => Promise.resolve(),
      });
      config.edgeServiceProvider(edge);
      const free = "plan=free,userkey=ling";
      const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
      await context.build();
      repository.notify(SSEResultState.Features, [pastry("stored")], "local-storage-store");
      expect(config.readiness).toBe(Readyness.Ready);
      await context.build();
      expect(told).toEqual([free, free]); // a store's features are not its answer

      repository.notify(SSEResultState.Features, [pastry("free", 2)], "omu");
      await context.build();
      expect(told.length).toBe(2);

      await context.attributeValue("plan", ["paid"]).build();
      expect(told.length).toBe(3);
      await context.build(); // it has not answered for this one
      expect(told.length).toBe(4);
      repository.notify(SSEResultState.Features, [pastry("paid", 3)], "omu");

      config.closeEdge();
      await config.newContext().build(); // another one is told
      expect(told.length).toBe(5);
    });

    it("asks again for the same context until the one that replaced another has answered", async () => {
      config = new EdgeFeatureHubConfig(url, "default/ling");
      const repository = config.repository() as InternalFeatureRepository;
      let told = 0;
      config.edgeServiceProvider(() => ({
        contextChange: () => {
          told++;
          return Promise.resolve(); // its features come later, if they do
        },
        clientEvaluated: () => false,
        requiresReplacementOnHeaderChange: () => false,
        close: () => {},
        poll: () => Promise.resolve(),
      }));
      await config.newContext().userKey("ling").build();
      repository.notify(SSEResultState.Features, [pastry("first")], "omu");
      config.closeEdge();
      await config.newContext().build();
      expect(told).toBe(2);
      await config.newContext().build();
      expect(told).toBe(3);
      repository.notify(SSEResultState.Features, [pastry("second", 2)], "omu");
      await config.newContext().build();
      expect(told).toBe(3);
    });

    // featurehub-protocol.yaml repository.connection_events.superseded
    it.each([
      ["a failure", false],
      ["a stale environment", false],
      ["features", false],
      ["features", true],
    ])(
      "ignore %s it reports after a listener replaced it as it was being made (same object: %s)",
      async (what, same) => {
        config = new EdgeFeatureHubConfig(url, "default/ling");
        const repository = config.repository() as InternalFeatureRepository;
        const closed: number[] = [];
        let made = 0;
        const edge = (n: number) => ({
          contextChange: () => Promise.resolve(),
          clientEvaluated: () => false,
          requiresReplacementOnHeaderChange: () => false,
          close: () => closed.push(n),
          poll: () => Promise.resolve(),
        });
        const only = edge(0);
        config.edgeServiceProvider(() => {
          const n = ++made;
          if (n === 1) {
            repository.notify(SSEResultState.Failure, null, "omu");
            if (what === "a failure") repository.notify(SSEResultState.Failure, null, "omu");
            if (what === "a stale environment") repository.markEnvironmentStale();
            if (what === "features") {
              repository.notify(SSEResultState.Features, [pastry("the older one", 9)], "omu");
            }
          } else {
            repository.notify(SSEResultState.Features, [pastry("the newer one")], "omu");
          }
          return same ? only : edge(n);
        });
        let replaced = false;
        config.addConnectionEventListener(() => {
          if (replaced) return;
          replaced = true;
          config.closeEdge();
          void config.newContext().build();
        });
        await config.newContext().userKey("ling").build();

        expect(made).toBe(2);
        expect(closed).toEqual(same ? [] : [1]);
        expect(config.connectionFailed).toBe(false);
        expect(config.environmentStale).toBe(false);
        expect(config.readiness).toBe(Readyness.Ready);
        expect(repository.feature("kwong_pastry").str).toBe(
          same ? "the older one" : "the newer one",
        );

        repository.notify(SSEResultState.Features, [pastry("later", 10)], "omu");
        expect(repository.feature("kwong_pastry").str).toBe("later"); // nothing more is ignored
      },
    );

    // featurehub-protocol.yaml repository.update_rule_new_context.changed_by_a_listener
    it.each(["a readiness listener", "a connection listener, as another is made,"])(
      "are for the newest context if %s changes it while it is changing",
      async (who) => {
        config = new EdgeFeatureHubConfig(url, "default/ling");
        const repository = config.repository() as InternalFeatureRepository;
        const told: string[] = [];
        let change: (() => void) | undefined;
        const changeOnce = () => {
          const now = change;
          change = undefined;
          now?.();
        };
        const makes = who !== "a readiness listener";
        config.edgeServiceProvider(() => {
          if (makes && change) repository.notify(SSEResultState.Failure, null, "omu");
          return {
            contextChange: (header: string) => {
              told.push(header);
              repository.notify(
                SSEResultState.Features,
                [pastry(header.slice(5, 9), told.length)],
                "omu",
              );
              return Promise.resolve();
            },
            clientEvaluated: () => false,
            requiresReplacementOnHeaderChange: () => false,
            close: () => {},
            poll: () => Promise.resolve(),
          };
        });
        const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
        await context.build();
        config.addReadinessListener((r) => {
          if (!makes && r === Readyness.Stale) changeOnce();
        });
        config.addConnectionEventListener(changeOnce);
        told.length = 0;
        change = () => void context.attributeValue("plan", ["gold"]).build();
        if (makes) config.closeEdge();
        await config.newContext().attributeValue("plan", ["paid"]).build();
        await wait(5);

        expect(told).toEqual(["plan=gold,userkey=ling"]);
        expect(repository.feature("kwong_pastry").value).toBe("gold");
        await context.build();
        expect(told.length).toBe(1);
      },
    );

    it("are for the newest context for every raw update listener, if one of them changes it", async () => {
      config = new EdgeFeatureHubConfig(url, "default/ling");
      const repository = config.repository() as InternalFeatureRepository;
      config.edgeServiceProvider(() => ({
        contextChange: () => Promise.resolve(),
        clientEvaluated: () => false,
        requiresReplacementOnHeaderChange: () => false,
        close: () => {},
        poll: () => Promise.resolve(),
      }));
      const context = config.newContext().userKey("ling");
      const told: string[] = [];
      const listener = (contextChanged: (header: string) => void) => ({
        processUpdates: () => {},
        processUpdate: () => {},
        deleteFeature: () => {},
        close: () => {},
        configChanged: () => {},
        connected: true,
        contextChanged,
      });
      repository.registerRawUpdateFeatureListener(
        listener((header) => {
          if (header.startsWith("plan=paid")) {
            void context.attributeValue("plan", ["gold"]).build();
          }
        }),
      );
      repository.registerRawUpdateFeatureListener(listener((header) => told.push(header)));
      void context.attributeValue("plan", ["paid"]).build();
      await wait(5);
      expect(told).toEqual(["plan=gold,userkey=ling"]);
    });

    it("ignore what the same object reported for a context that has changed since", async () => {
      config = new EdgeFeatureHubConfig(url, "default/ling");
      const repository = config.repository() as InternalFeatureRepository;
      const told: string[] = [];
      let made = 0;
      const only = {
        contextChange: (header: string) => {
          told.push(header);
          return Promise.resolve();
        },
        clientEvaluated: () => false,
        requiresReplacementOnHeaderChange: () => false,
        close: () => {},
        poll: () => Promise.resolve(),
      };
      config.edgeServiceProvider(() => {
        if (++made === 1) {
          const free = repository.receiverForContext!("plan=free,userkey=ling");
          free.notify(SSEResultState.Failure, null, "omu");
          free.notify(SSEResultState.Features, [pastry("for free")], "omu");
          void context.attributeValue("plan", ["paid"]).build();
        }
        return only;
      });
      const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
      let replaced = false;
      config.addConnectionEventListener(() => {
        if (replaced) return;
        replaced = true;
        config.closeEdge();
        void config.newContext().build();
      });
      void context.build();
      await wait(5);
      expect(made).toBe(2);
      expect(repository.contextAnswered).toBe(false);
      expect(repository.feature("kwong_pastry").exists).toBe(false);
      expect(told.at(-1)).toBe("plan=paid,userkey=ling");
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
