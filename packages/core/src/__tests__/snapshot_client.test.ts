import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  decodeFeatureSnapshot,
  featureSnapshotConfig,
  FeatureSnapshotEdgeService,
  FeatureSnapshotFormatError,
  type FeatureState,
  FeatureValueType,
  type InternalFeatureRepository,
  Readyness,
  RolloutStrategyAttributeConditional,
  RolloutStrategyFieldType,
  setTestPolling,
  snapshotRequestUrl,
} from "../index";

const until = async (check: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const feature = (key: string, version: number, value: unknown): FeatureState =>
  ({
    id: `${key}-id`,
    key,
    version,
    type: FeatureValueType.String,
    value,
    l: false,
  }) as FeatureState;

describe("snapshotRequestUrl", () => {
  it("adds the context after the URL's own parameters, a list as repeated parameters", () => {
    expect(
      snapshotRequestUrl("https://my.app/api/features?app=web", {
        userkey: "fred",
        country: "nz",
        tags: ["a", "b"],
      }),
    ).toBe("https://my.app/api/features?app=web&country=nz&tags=a&tags=b&userkey=fred");
  });

  it("uses the URL unchanged when the context has no attributes", () => {
    expect(snapshotRequestUrl("https://my.app/api/features", {})).toBe(
      "https://my.app/api/features",
    );
  });

  it("lets a context attribute replace a URL parameter of the same name", () => {
    expect(
      snapshotRequestUrl("https://my.app/features?country=au", {
        country: "th",
        fhubWhenActive: "2020-01-01T00:00:00Z",
      }),
    ).toBe("https://my.app/features?country=th&fhubWhenActive=2020-01-01T00%3A00%3A00Z");
  });

  it("works with a relative URL", () => {
    expect(snapshotRequestUrl("/api/features?app=web", { userkey: "ling orm" })).toBe(
      "/api/features?app=web&userkey=ling%20orm",
    );
  });

  it("sends a date-time as UTC ISO-8601, to the second", () => {
    expect(
      snapshotRequestUrl("https://my.app/features", { since: new Date("2026-11-17T02:47:28Z") }),
    ).toBe("https://my.app/features?since=2026-11-17T02%3A47%3A28Z");
  });
});

describe("decodeFeatureSnapshot", () => {
  const colour = { id: "c1", key: "colour", version: 1, type: "STRING", value: "green" };

  it("reads an object, its JSON, or a bare array", () => {
    const sha = "b".repeat(64);
    expect(decodeFeatureSnapshot({ sha, features: [colour] })).toEqual({ sha, features: [colour] });
    expect(decodeFeatureSnapshot(JSON.stringify({ sha, features: [colour] }))).toEqual({
      sha,
      features: [colour],
    });
    expect(decodeFeatureSnapshot([colour])).toEqual({ features: [colour] });
  });

  it("leaves a snapshot without a sha without one", () => {
    expect(decodeFeatureSnapshot({ features: [colour] }).sha).toBeUndefined();
    expect(decodeFeatureSnapshot({ sha: 42, features: [colour] }).sha).toBeUndefined();
  });

  it.each([
    ["invalid JSON", "{"],
    ["no features", { sha: "x" }],
    ["features not a list", { features: {} }],
    ["a number", 42],
    ["null", null],
    ["HTML", "<html></html>"],
    ["a feature with no version", { features: [{ ...colour, version: undefined }] }],
    ["a feature with a null version", { features: [{ ...colour, version: null }] }],
    ["a feature with no key", { features: [{ ...colour, key: undefined }] }],
    ["a feature with a bad type", { features: [{ ...colour, type: "COLOUR" }] }],
  ])("refuses %s", (_name, data) => {
    expect(() => decodeFeatureSnapshot(data)).toThrow(FeatureSnapshotFormatError);
  });
});

describe("the snapshot client", () => {
  let server: Server;
  let base: string;
  let requests: IncomingMessage[];
  let respond: (req: IncomingMessage, res: ServerResponse, n: number) => void;
  let configs: Array<ReturnType<typeof featureSnapshotConfig>>;

  const ok = (res: ServerResponse, features: FeatureState[], etag?: string) => {
    res.writeHead(200, {
      "content-type": "application/json",
      ...(etag ? { etag } : {}),
    });
    res.end(JSON.stringify({ features }));
  };

  beforeEach(async () => {
    requests = [];
    configs = [];
    server = createServer((req, res) => {
      requests.push(req);
      respond(req, res, requests.length);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/features`;
  });

  afterEach(async () => {
    configs.forEach((c) => c.close());
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const make = (options: Parameters<typeof featureSnapshotConfig>[0]) => {
    const config = featureSnapshotConfig(options);
    configs.push(config);
    return config;
  };
  const repo = (config: ReturnType<typeof featureSnapshotConfig>) =>
    config.repository() as InternalFeatureRepository;

  it("sends the context and loads the server's features", async () => {
    respond = (_req, res) => ok(res, [feature("colour", 1, "green")]);
    const config = make({ url: base, intervalMs: 0 });

    const context = await config
      .newContext()
      .country("nz" as any)
      .userKey("lingling")
      .build();

    expect(requests[0]!.url).toBe("/features?country=nz&userkey=lingling");
    expect(requests[0]!.headers["accept"]).toBe("application/json");
    expect(context.getString("colour")).toBe("green");
    expect(config.readiness).toBe(Readyness.Ready);
  });

  it("evaluates locally when it does not send the context", async () => {
    respond = (_req, res) =>
      ok(res, [
        {
          ...feature("colour", 1, "blue"),
          strategies: [
            {
              id: "th",
              value: "gold",
              attributes: [
                {
                  fieldName: "country",
                  type: RolloutStrategyFieldType.String,
                  conditional: RolloutStrategyAttributeConditional.Equals,
                  values: ["th"],
                },
              ],
            },
          ],
        } as FeatureState,
      ]);
    const config = make({ url: base, sendContext: false, intervalMs: 0 });

    const thai = await config.newContext().attributeValue("country", "th").build();
    await until(() => repo(config).readyness === Readyness.Ready);
    const other = config.newContext().attributeValue("country", "nz");

    expect(requests[0]!.url).toBe("/features");
    expect(thai.getString("colour")).toBe("gold");
    expect(other.getString("colour")).toBe("blue");
  });

  it("sends the ETag back for the same URL, and keeps the features on a 304", async () => {
    respond = (req, res, n) => {
      if (n === 1) ok(res, [feature("colour", 1, "green")], '"v1"');
      else {
        res.writeHead(req.headers["if-none-match"] === '"v1"' ? 304 : 500);
        res.end();
      }
    };
    const config = make({ url: base, intervalMs: 5000 });
    const ctx = await config.newContext().userKey("orm").build();

    await until(() => requests.length >= 2, 7000);

    expect(requests[1]!.headers["if-none-match"]).toBe('"v1"');
    expect(ctx.getString("colour")).toBe("green");
  }, 10000);

  it("falls back to the snapshot's sha in quotes when the server sends no ETag", async () => {
    respond = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sha: "a".repeat(64), features: [feature("colour", 1, "green")] }));
    };
    const config = make({ url: base, intervalMs: 5000 });

    await config.newContext().userKey("orm").build();
    await until(() => requests.length >= 2, 7000);

    expect(requests[1]!.headers["if-none-match"]).toBe(`"${"a".repeat(64)}"`);
  }, 10000);

  // client-no-sha
  it("stores no ETag when the server sends neither an ETag nor a sha", async () => {
    respond = (_req, res, n) => {
      if (n === 1) ok(res, [feature("colour", 1, "green")], '"v1"');
      else ok(res, [feature("colour", 2, "blue")]);
    };
    const config = make({ url: base, intervalMs: 5000 });

    const ctx = await config.newContext().userKey("orm").build();
    await until(() => requests.length >= 3, 12000);

    // the second response had neither, so the one before it is forgotten too
    expect(requests[1]!.headers["if-none-match"]).toBe('"v1"');
    expect(requests[2]!.headers["if-none-match"]).toBeUndefined();
    expect(ctx.getString("colour")).toBe("blue");
  }, 15000);

  it("never sends an application's If-None-Match header, only its own", async () => {
    respond = (_req, res) => ok(res, [feature("colour", 1, "green")], '"v1"');
    const config = make({
      url: base,
      intervalMs: 5000,
      headers: { "if-none-match": '"keep-silent"' },
    });

    await config.newContext().userKey("orm").build();
    await until(() => requests.length >= 2, 7000);

    // a 304 to the first request would leave it with no features
    expect(requests[0]!.headers["if-none-match"]).toBeUndefined();
    expect(requests[1]!.headers["if-none-match"]).toBe('"v1"');
  }, 10000);

  // client-if-none-match-per-url
  it("sends no If-None-Match on the first request after a context change", async () => {
    respond = (_req, res) => ok(res, [feature("colour", 1, "green")], '"v1"');
    const config = make({ url: base, intervalMs: 0 });
    const ctx = config.newContext();

    await ctx.attributeValue("plan", "paid").build();
    await ctx.attributeValue("plan", "free").build();

    expect(requests).toHaveLength(2);
    expect(requests[1]!.url).toBe("/features?plan=free");
    expect(requests[1]!.headers["if-none-match"]).toBeUndefined();
  });

  // client-discards-stale-context
  it("does not load a response that arrives after the context changed", async () => {
    let release: (() => void) | undefined;
    respond = (req, res) => {
      if (req.url === "/features?plan=paid") {
        release = () => ok(res, [feature("colour", 1, "paid-colour")]);
      } else {
        ok(res, [feature("colour", 2, "free-colour")]);
      }
    };
    const config = make({ url: base, intervalMs: 0 });
    const ctx = config.newContext();

    const forPaid = ctx.attributeValue("plan", "paid").build();
    await until(() => release !== undefined);
    const forFree = ctx.attributeValue("plan", "free").build();
    release!();
    await Promise.all([forPaid, forFree]);

    expect(ctx.getString("colour")).toBe("free-colour");
  });

  it("makes one request at a time, and keeps one poll timer, when context changes wait on a request", async () => {
    // test mode allows a short interval, so the polling can be watched
    setTestPolling(true);
    let inFlight = 0;
    let mostInFlight = 0;
    let release: (() => void) | undefined;
    respond = (_req, res, n) => {
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      const answer = () => {
        inFlight--;
        ok(res, [feature("colour", n, "green")]);
      };
      if (n === 1) {
        release = answer; // the first request is held while the contexts change
      } else {
        setTimeout(answer, 30);
      }
    };

    const config = make({ url: base, intervalMs: 200 });
    const service = new FeatureSnapshotEdgeService(repo(config), { url: base, intervalMs: 200 });
    try {
      const first = service.poll();
      await until(() => release !== undefined);
      const forPaid = service.contextChange("", { plan: "paid" });
      const forFree = service.contextChange("", { plan: "free" });
      release!();
      await Promise.all([first, forPaid, forFree]);

      expect(mostInFlight).toBe(1);

      // one timer chain: about one request per interval, and none at all once closed
      const before = requests.length;
      await new Promise((r) => setTimeout(r, 700));
      expect(requests.length - before).toBeLessThanOrEqual(4);

      service.close();
      await new Promise((r) => setTimeout(r, 100));
      const atClose = requests.length;
      await new Promise((r) => setTimeout(r, 500));
      expect(requests.length).toBe(atClose);
    } finally {
      service.close();
      setTestPolling(false);
    }
  });

  // client-rejection
  it.each([401, 408])(
    "stops for good on a %d and tells the repository it failed",
    async (status) => {
      respond = (_req, res) => {
        res.writeHead(status);
        res.end();
      };
      const config = make({ url: base, intervalMs: 5000 });

      await config.newContext().userKey("kornaphat").build();
      await new Promise((r) => setTimeout(r, 50));

      expect(config.readiness).toBe(Readyness.Failed);
      expect(requests).toHaveLength(1);
    },
  );

  // client-retry
  it.each([500, 429])(
    "retries after a %d, staying not ready until a request succeeds",
    async (status) => {
      respond = (_req, res, n) => {
        if (n === 1) {
          res.writeHead(status);
          res.end();
        } else {
          ok(res, [feature("colour", 1, "green")]);
        }
      };
      const config = make({ url: base, intervalMs: 5000 });

      await config.newContext().userKey("sirilak").build();
      expect(config.readiness).toBe(Readyness.NotReady);

      await until(() => config.readiness === Readyness.Ready, 7000);
      expect(requests).toHaveLength(2);
    },
    10000,
  );

  it("polls passively only when a feature is evaluated after the interval", async () => {
    respond = (_req, res) => ok(res, [feature("colour", 1, "green")]);
    const config = make({ url: base, intervalMs: 0, passive: true });
    const ctx = await config.newContext().userKey("chago").build();

    ctx.getString("colour");
    ctx.getString("colour");
    await new Promise((r) => setTimeout(r, 50));

    // an interval of 0 fetches once, however many evaluations follow
    expect(requests).toHaveLength(1);
  });

  it("sends the config's extra headers", async () => {
    respond = (_req, res) => ok(res, [feature("colour", 1, "green")]);
    const config = make({
      url: base,
      intervalMs: 0,
      headers: { "x-gateway-key": "always-wonder" },
    });

    await config.newContext().userKey("orm").build();

    expect(requests[0]!.headers["x-gateway-key"]).toBe("always-wonder");
  });

  it("refuses an interval under 5 seconds", () => {
    expect(() => featureSnapshotConfig({ url: base, intervalMs: 1000 })).toThrow(/5000ms/);
  });
});
