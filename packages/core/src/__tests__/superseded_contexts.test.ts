import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ClientFeatureRepository,
  contextSha,
  type CryptoProvider,
  EdgeFeatureHubConfig,
  type EdgeService,
  type EventSource,
  type EventSourceProvider,
  type FeatureHubConfig,
  FeatureHubEventSourceClient,
  FeatureHubPollingClient,
  FeatureSnapshotEdgeService,
  type FeatureState,
  FeatureValueType,
  PollingBase,
  Readyness,
  SSEResultState,
  webCryptoHexHash,
} from "../index";

// featurehub-protocol.yaml providers.context_change.requests, transport.context_of_features

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean) => {
  const end = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await wait(2);
  }
};

const LING = "userkey=ling";
const ORM = "userkey=orm";
const pastry = (value: string) =>
  ({
    id: "1",
    key: "kwong_pastry",
    version: 1,
    type: FeatureValueType.String,
    value,
  }) as FeatureState;

const slow =
  (delay: (data: string) => number): CryptoProvider =>
  async (algorithm, data) => {
    await wait(delay(data));
    return webCryptoHexHash(algorithm, data);
  };

/** a repository whose context is changed as ServerEvalFeatureContext does it */
function follow(repo: ClientFeatureRepository, edge: EdgeService, header: string) {
  repo.notReady();
  if (edge.requiresReplacementOnHeaderChange()) edge.close();
  void repo.contextChanged(header);
  return edge.contextChange(header, { userkey: header.split("=")[1]! }).catch(() => {});
}

class TestPoller extends PollingBase {
  static hash: CryptoProvider = webCryptoHexHash;
}

describe("a request for an earlier context", () => {
  let server: Server;
  let url: string;
  let requests: Array<{
    header: string | undefined;
    sha: string | null;
    user: string;
    ifNoneMatch: string | undefined;
    res: ServerResponse;
  }>;
  let repo: ClientFeatureRepository;
  let edge: EdgeService;

  const reply = (n: number, status: number, value?: string) => {
    const r = requests[n]!;
    r.res.statusCode = status;
    r.res.end(value === undefined ? "" : JSON.stringify([{ id: "e", features: [pastry(value)] }]));
  };

  const config = () =>
    ({
      getHost: () => url,
      getApiKeys: () => ["default/ling"],
      clientEvaluated: () => false,
      isClosed: false,
    }) as unknown as FeatureHubConfig;

  const polling = () => {
    FeatureHubPollingClient.pollingClientProvider = (options, u, frequency, callback) =>
      new (TestPoller as any)(u, frequency, TestPoller.hash, options, callback);
    return new FeatureHubPollingClient(repo, config(), 0);
  };

  beforeEach(async () => {
    requests = [];
    TestPoller.hash = webCryptoHexHash;
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const q = new URL(req.url!, "http://x").searchParams;
      const header = req.headers["x-featurehub"] as string | undefined;
      requests.push({
        header,
        sha: q.get("contextSha"),
        user: q.get("userkey") ?? header?.split("=")[1] ?? "",
        ifNoneMatch: req.headers["if-none-match"],
        res,
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    repo = new ClientFeatureRepository();
  });

  afterEach(async () => {
    edge?.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  describe.each([
    ["polling", polling],
    [
      "polling, closed",
      () => {
        const p = polling();
        p.close();
        return p;
      },
    ],
    [
      "the snapshot client",
      () => new FeatureSnapshotEdgeService(repo, { url: `${url}f`, intervalMs: 0 }),
    ],
  ])("%s", (name, create) => {
    const accept =
      name === "the snapshot client"
        ? (n: number, v: string) => {
            requests[n]!.res.end(JSON.stringify([pastry(v)]));
          }
        : (n: number, v: string) => reply(n, 200, v);

    it.each([403, 236, 500, 200, 304])("is ignored when it is answered %i", async (status) => {
      edge = create();
      void follow(repo, edge, LING);
      await until(() => requests.length === 1);
      const orm = follow(repo, edge, ORM);
      if (status === 200) accept(0, "for ling");
      else reply(0, status, status === 236 ? "for ling" : undefined);

      await until(() => requests.length === 2);
      expect(requests[1]!.user).toBe("orm");
      expect(repo.connectionFailed).toBe(false);
      expect(repo.environmentStale).toBe(false);
      expect(repo.getString("kwong_pastry")).toBeUndefined();

      accept(1, "for orm");
      await orm;
      expect(repo.getString("kwong_pastry")).toBe("for orm");
      expect(repo.readyness).toBe(Readyness.Ready);
    });

    it("still fails when the new one is rejected too", async () => {
      edge = create();
      void follow(repo, edge, LING);
      await until(() => requests.length === 1);
      void follow(repo, edge, ORM);
      reply(0, 403);
      await until(() => requests.length === 2);
      reply(1, 403);
      await until(() => repo.connectionFailed);
    });

    it("is ignored after a change back to the same context", async () => {
      edge = create();
      void follow(repo, edge, LING);
      await until(() => requests.length === 1);
      void follow(repo, edge, ORM);
      const again = follow(repo, edge, LING);
      reply(0, 403);
      await until(() => requests.length >= 2 && requests.at(-1)!.user === "ling");
      expect(repo.connectionFailed).toBe(false);
      requests.slice(1).forEach((_, i) => accept(i + 1, "for ling"));
      await again;
      expect(repo.getString("kwong_pastry")).toBe("for ling");
    });
  });

  it("polling sends the header and the contextSha of one context, however slow the SHA", async () => {
    // ling's SHA arrives after orm's
    TestPoller.hash = slow((data) => (data === LING ? 40 : 10));
    edge = polling();
    for (const pause of [0, 1, 5, 20, 45]) {
      void follow(repo, edge, LING);
      await wait(pause);
      void (edge as FeatureHubPollingClient).poll().catch(() => {});
      const orm = follow(repo, edge, ORM);
      void (edge as FeatureHubPollingClient).poll().catch(() => {});
      const answering = setInterval(
        () => requests.filter((r) => !r.res.writableEnded).forEach((r) => r.res.end("[]")),
        5,
      );
      await orm;
      clearInterval(answering);
      expect(requests.at(-1)!.header).toBe(ORM);
    }
    for (const r of requests) expect(r.sha).toBe(await contextSha(r.header!));
  });

  it("the snapshot client never sends the application's own If-None-Match", async () => {
    edge = new FeatureSnapshotEdgeService(repo, {
      url: `${url}f`,
      intervalMs: 0,
      headers: { "if-none-match": '"tofu"', "If-None-Match": '"tofu"' },
    });
    const ling = follow(repo, edge, LING);
    await until(() => requests.length === 1);
    expect(requests[0]!.ifNoneMatch).toBeUndefined();
    requests[0]!.res.end("[]");
    await ling;
  });
});

describe("a stream for an earlier context", () => {
  const original = {
    provider: FeatureHubEventSourceClient.eventSourceProvider,
    hash: FeatureHubEventSourceClient.contextHash,
    manages: FeatureHubEventSourceClient.sdkManagesReconnection,
  };

  class FakeStream {
    static all: FakeStream[] = [];
    readyState = 1;
    closed = false;
    onerror?: (e: unknown) => void;
    readonly listeners: Record<string, (e: unknown) => void> = {};
    constructor(
      readonly url: string,
      readonly header: string | undefined,
    ) {
      FakeStream.all.push(this);
    }
    addEventListener(name: string, l: (e: unknown) => void) {
      this.listeners[name] = l;
    }
    send(name: string, data: unknown) {
      this.listeners[name]!({ data: JSON.stringify(data) });
    }
    close() {
      this.closed = true;
    }
  }

  let repo: ClientFeatureRepository;
  let edge: FeatureHubEventSourceClient;

  beforeEach(() => {
    FakeStream.all = [];
    FeatureHubEventSourceClient.sdkManagesReconnection = true;
    FeatureHubEventSourceClient.eventSourceProvider = ((u: string, dict: any) =>
      new FakeStream(
        u,
        dict?.headers?.["x-featurehub"],
      ) as unknown as EventSource) as EventSourceProvider;
    repo = new ClientFeatureRepository();
    edge = new FeatureHubEventSourceClient(
      {
        url: () => "http://localhost/features/default/ling",
        clientEvaluated: () => false,
        isClosed: false,
      } as unknown as FeatureHubConfig,
      repo,
    );
  });

  afterEach(() => {
    edge.close();
    FeatureHubEventSourceClient.eventSourceProvider = original.provider;
    FeatureHubEventSourceClient.contextHash = original.hash;
    FeatureHubEventSourceClient.sdkManagesReconnection = original.manages;
  });

  it.each([
    ["a 403", (s: FakeStream) => s.onerror?.({ code: 403 })],
    ["a failure", (s: FakeStream) => s.send("failure", null)],
    ["edge.stale", (s: FakeStream) => s.send("config", { "edge.stale": true })],
    ["features", (s: FakeStream) => s.send("features", [pastry("for ling")])],
    ["an ended connection", (s: FakeStream) => s.onerror?.({})],
  ])("is ignored: %s", async (_name, end) => {
    await follow(repo, edge, LING);
    const ling = FakeStream.all[0]!;
    FeatureHubEventSourceClient.contextHash = slow(() => 20);

    // without the repository's or the context's help
    const orm = edge.contextChange(ORM);
    end(ling);
    await orm;
    end(ling);

    expect(repo.connectionFailed).toBe(false);
    expect(repo.environmentStale).toBe(false);
    expect(ling.closed).toBe(true);
    expect(repo.getString("kwong_pastry")).toBeUndefined();
    expect(FakeStream.all.map((s) => s.header)).toEqual([LING, ORM]);
    FakeStream.all[1]!.send("features", [pastry("for orm")]);
    expect(repo.getString("kwong_pastry")).toBe("for orm");
  });

  it("is never asked for with another's contextSha", async () => {
    FeatureHubEventSourceClient.contextHash = slow((data) => (data === LING ? 40 : 10));
    for (const pause of [0, 1, 5, 20, 45]) {
      void follow(repo, edge, LING);
      await wait(pause);
      void edge.poll();
      const orm = follow(repo, edge, ORM);
      void edge.poll();
      await orm;
      await wait(45);
      expect(FakeStream.all.at(-1)!.header).toBe(ORM);
      expect(FakeStream.all.filter((s) => !s.closed).length).toBe(1);
    }
    for (const s of FakeStream.all) {
      expect(new URL(s.url).searchParams.get("contextSha")).toBe(await contextSha(s.header!));
    }
  });

  it("stays open when the same context is asked for again", async () => {
    await follow(repo, edge, LING);
    await edge.contextChange(LING);
    expect(FakeStream.all.length).toBe(1);

    FeatureHubEventSourceClient.contextHash = slow(() => 10);
    await Promise.all([edge.contextChange(ORM), edge.contextChange(ORM)]);
    expect(FakeStream.all.map((s) => s.header)).toEqual([LING, ORM]);
  });

  it("is not opened once it is closed while the SHA is worked out", async () => {
    FeatureHubEventSourceClient.contextHash = slow(() => 10);
    const ling = follow(repo, edge, LING);
    edge.close();
    await ling;
    expect(FakeStream.all).toEqual([]);
  });
});

describe("a custom edge service's receiver", () => {
  it("ignores everything for an earlier context", () => {
    const repo = new ClientFeatureRepository();
    void repo.contextChanged(LING);
    const ling = repo.receiverForContext(LING);
    ling.notify(SSEResultState.Features, [pastry("for ling")], "tofu-transport");
    expect(repo.getString("kwong_pastry")).toBe("for ling");

    repo.notReady();
    void repo.contextChanged(ORM);
    const late = () => {
      ling.notify(SSEResultState.Features, [pastry("late")], "tofu-transport");
      ling.notify(SSEResultState.Feature, { ...pastry("late"), version: 9 }, "tofu-transport");
      ling.notify(SSEResultState.DeleteFeature, { id: "1", version: 0 }, "tofu-transport");
      ling.notify(SSEResultState.Failure, null, "tofu-transport");
      ling.markEnvironmentStale();
    };
    late();
    expect(ling.current).toBe(false);
    expect(repo.getString("kwong_pastry")).toBe("for ling");
    expect(repo.readyness).toBe(Readyness.Stale);
    expect(repo.connectionFailed || repo.environmentStale).toBe(false);
    // made late, for a context that is already over
    expect(repo.receiverForContext(LING).current).toBe(false);

    const orm = repo.receiverForContext(ORM);
    orm.notify(SSEResultState.Features, [pastry("for orm")], "tofu-transport");
    expect(repo.getString("kwong_pastry")).toBe("for orm");
    expect(repo.readyness).toBe(Readyness.Ready);

    // back to ling: another change, so the first receiver is still over
    repo.notReady();
    void repo.contextChanged(LING);
    late();
    expect(repo.getString("kwong_pastry")).toBe("for orm");
    expect(repo.receiverForContext(LING).current).toBe(true);
  });

  it("is what an edge service is given by a config", async () => {
    const config = new EdgeFeatureHubConfig("http://localhost", "default/ling");
    const contexts: string[] = [];
    config.edgeServiceProvider((repository) => ({
      contextChange: async (header) => {
        const receiver = repository.receiverForContext!(header);
        contexts.push(header);
        await wait(header === LING ? 30 : 5);
        receiver.notify(SSEResultState.Features, [pastry(header)], "tofu-transport");
      },
      clientEvaluated: () => false,
      requiresReplacementOnHeaderChange: () => false,
      close: () => {},
      poll: () => Promise.resolve(),
    }));
    const context = config.newContext();
    void context.userKey("ling").build();
    await context.userKey("orm").build();
    await wait(40);
    expect(contexts).toEqual([LING, ORM]);
    expect(context.getString("kwong_pastry")).toBe(ORM);
    config.close();
    vi.restoreAllMocks();
  });
});
