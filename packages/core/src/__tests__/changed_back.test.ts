import { createServer, type Server, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  EdgeFeatureHubConfig,
  type EventSource,
  FeatureHubEventSourceClient,
  FeatureHubPollingClient,
  FeatureSnapshotEdgeService,
  type FeatureState,
  FeatureValueType,
  type InternalFeatureRepository,
  PollingBase,
  Readyness,
  SSEResultState,
  webCryptoHexHash,
} from "../index";

// featurehub-protocol.yaml providers.context_change.requests.changed_by_a_listener, where the listener puts the plan
// back as it was: the connection is never told of the plan in between, and the repository awaits the features again

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
class TestPoller extends PollingBase {}

describe("a listener that changes the user's plan back while it is changing", () => {
  let server: Server;
  let url: string;
  let asked: number;
  let config: EdgeFeatureHubConfig;
  const original = {
    polling: FeatureHubPollingClient.pollingClientProvider,
    source: FeatureHubEventSourceClient.eventSourceProvider,
  };
  const pastry = () =>
    ({
      id: "1",
      key: "kwong_pastry",
      version: asked,
      type: FeatureValueType.String,
      value: `answer ${asked}`,
    }) as FeatureState;

  beforeEach(async () => {
    asked = 0;
    server = createServer((req, res: ServerResponse) => {
      asked++;
      if (req.headers["if-none-match"]) {
        res.statusCode = 304; // the features are the same, and so are the ones held
        res.end();
        return;
      }
      res.setHeader("etag", '"omu"');
      if (!req.url!.startsWith("/features")) {
        res.end(JSON.stringify({ features: [pastry()] }));
        return;
      }
      res.end(JSON.stringify([{ id: "e", features: [pastry()] }]));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    FeatureHubPollingClient.pollingClientProvider = (options, u, frequency, callback) =>
      new (TestPoller as any)(u, frequency, webCryptoHexHash, options, callback);
    FeatureHubEventSourceClient.eventSourceProvider = () => {
      asked++;
      const features = pastry();
      return {
        addEventListener: (name: string, listener: (e: unknown) => void) => {
          if (name === "features")
            setTimeout(() => listener({ data: JSON.stringify([features]), lastEventId: "" }), 5);
        },
        close: () => {},
      } as unknown as EventSource;
    };
  });

  afterEach(async () => {
    config.forceClose();
    FeatureHubPollingClient.pollingClientProvider = original.polling;
    FeatureHubEventSourceClient.eventSourceProvider = original.source;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const connect: Record<string, () => void> = {
    "active polling": () => config.restActive(60000),
    "passive polling": () => config.restPassive(60000),
    "passive polling with an interval of 0": () => config.restPassive(0),
    streaming: () => config.streaming(),
    "a server of the application's own": () =>
      config.edgeServiceProvider(
        (repository) => new FeatureSnapshotEdgeService(repository, { url }),
      ),
    "a connection of the application's own": () =>
      config.edgeServiceProvider((repository) => ({
        contextChange: async (header: string) => {
          const receiver = repository.receiverForContext!(header);
          asked++;
          const features = [pastry()];
          await wait(5);
          receiver.notify(SSEResultState.Features, features, "omu");
        },
        clientEvaluated: () => false,
        requiresReplacementOnHeaderChange: () => false,
        close: () => {},
        poll: () => Promise.resolve(),
      })),
  };

  // the connection exists already, so nothing else finds that the older change has been replaced
  it.each(Object.keys(connect))(
    "is asked for the newest plan when a store that is told of one changes it: %s",
    async (how) => {
      config = new EdgeFeatureHubConfig(url, "default/ling");
      connect[how]!();
      const repository = config.repository() as InternalFeatureRepository;
      const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
      await context.build();

      let gold: Promise<unknown> | undefined;
      const store = { processUpdates: () => {}, close: () => {} };
      const told: string[] = [];
      repository.registerRawUpdateFeatureListener({
        ...store,
        contextChanged: (header: string) => {
          if (header.includes("paid")) {
            gold ??= context.attributeValue("plan", ["gold"]).build();
          }
        },
      } as never);
      repository.registerRawUpdateFeatureListener({
        ...store,
        contextChanged: (header: string) => void told.push(header.split(",")[0]!),
      } as never);

      const plans: string[] = [];
      const edge = (
        context as unknown as {
          _currentEdge: { contextChange: (header: string, attributes: unknown) => Promise<void> };
        }
      )._currentEdge;
      const change = edge.contextChange.bind(edge);
      edge.contextChange = (header: string, attributes: unknown) => {
        plans.push(header.split(",")[0]!);
        return change(header, attributes);
      };
      const paid = context.attributeValue("plan", ["paid"]).build();
      await Promise.race([Promise.all([paid, gold]), wait(1000)]);
      await wait(20);

      expect(plans).toEqual(["plan=gold"]);
      expect(told.at(-1)).toBe("plan=gold");
      expect(config.readiness).toBe(Readyness.Ready);
      expect(context.getString("kwong_pastry")).toBe("answer 2");
    },
  );

  it("is asked for the newest plan when the connection it replaces changes it as it closes", async () => {
    config = new EdgeFeatureHubConfig(url, "default/ling");
    const plans: string[] = [];
    let gold: Promise<unknown> | undefined;
    config.edgeServiceProvider((repository) => ({
      contextChange: async (header: string) => {
        plans.push(header.split(",")[0]!);
        asked++;
        const features = [pastry()];
        await wait(5);
        repository.receiverForContext!(header).notify(SSEResultState.Features, features, "omu");
      },
      clientEvaluated: () => false,
      requiresReplacementOnHeaderChange: () => true,
      close: () => {
        if (plans.length === 1) gold ??= context.attributeValue("plan", ["gold"]).build();
      },
      poll: () => Promise.resolve(),
    }));
    const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
    await context.build();

    const paid = context.attributeValue("plan", ["paid"]).build();
    await Promise.race([Promise.all([paid, gold]), wait(1000)]);
    await wait(20);

    expect(plans).toEqual(["plan=free", "plan=gold"]);
    expect(context.getString("kwong_pastry")).toBe("answer 2");
  });

  it.each(Object.keys(connect))("has its features asked for again: %s", async (how) => {
    config = new EdgeFeatureHubConfig(url, "default/ling");
    connect[how]!();
    const repository = config.repository() as InternalFeatureRepository;
    const context = config.newContext().userKey("ling").attributeValue("plan", ["free"]);
    await context.build();
    expect(context.getString("kwong_pastry")).toBe("answer 1");

    let back: Promise<unknown> | undefined;
    config.addReadinessListener((readiness) => {
      if (readiness === Readyness.Stale) {
        back ??= context.attributeValue("plan", ["free"]).build();
      }
    });
    const paid = context.attributeValue("plan", ["paid"]).build();
    await Promise.race([Promise.all([paid, back]), wait(1000)]);

    expect(asked).toBe(2);
    expect(config.readiness).toBe(Readyness.Ready);
    expect(context.getString("kwong_pastry")).toBe("answer 2");

    // later updates count
    repository.notify(
      SSEResultState.Feature,
      { ...pastry(), version: 9, value: "omu&co" } as FeatureState,
      "omu",
    );
    expect(context.getString("kwong_pastry")).toBe("omu&co");
    await context.build();
    expect(asked).toBe(2);
  });
});
