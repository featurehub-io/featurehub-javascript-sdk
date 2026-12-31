import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ClientFeatureRepository,
  EdgeFeatureHubConfig,
  FeatureHubEventSourceClient,
  FeatureHubPollingClient,
  FeaturePostUpdater,
  featureSnapshotConfig,
  type FeatureState,
  FeatureValueType,
  fhLog,
  InvalidConfigurationError,
  PollingBase,
  type RawUpdateFeatureListener,
  Readyness,
  SSEResultState,
} from "../index";
import { fetchUrl, parseUrl } from "../network/request_url";

const feature = (id: string, key: string, value: string): FeatureState =>
  ({ id, key, version: 1, type: FeatureValueType.String, value, l: false }) as FeatureState;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// feature-store.yaml yaml.store.after_featurehub
describe("a YAML store created once FeatureHub's features have arrived", () => {
  const pastry = feature("1", "kwong-pastry", "from FeatureHub");
  const fromFile = [feature("9", "tofu", "from the file"), feature("8", "kwong-pastry", "file")];

  it("changes nothing, and no listener is told of it", async () => {
    const repo = new ClientFeatureRepository();
    repo.notify(SSEResultState.Features, [pastry], "polling");
    const processUpdates = vi.fn();
    repo.registerRawUpdateFeatureListener({
      processUpdates,
    } as unknown as RawUpdateFeatureListener);

    repo.notify(SSEResultState.Features, fromFile, "local-yaml-store");
    await Promise.resolve();

    expect(repo.feature("kwong-pastry").value).toBe("from FeatureHub");
    expect(repo.feature("tofu").exists).toBe(false);
    expect(processUpdates).not.toHaveBeenCalled();
  });

  it("does not end the wait for the features of the user's new plan", () => {
    const repo = new ClientFeatureRepository();
    repo.notify(SSEResultState.Features, [pastry], "polling");
    repo.notReady(); // their plan goes from free to paid
    repo.notify(SSEResultState.Features, fromFile, "local-yaml-store");
    expect(repo.readyness).toBe(Readyness.Stale);
    expect(repo.feature("kwong-pastry").value).toBe("from FeatureHub");
  });

  it("still supplies them before that, or if FeatureHub never answers", () => {
    const repo = new ClientFeatureRepository();
    repo.notify(SSEResultState.Failure, null, "polling");
    repo.notify(SSEResultState.Features, fromFile, "local-yaml-store");
    expect(repo.feature("tofu").value).toBe("from the file");

    const first = new ClientFeatureRepository();
    first.notify(SSEResultState.Features, fromFile, "local-yaml-store");
    first.notify(SSEResultState.Features, [pastry], "polling");
    expect(first.feature("tofu").exists).toBe(false);
  });
});

// featurehub-protocol.yaml featurehub_edge.request_url.in_logs
describe("what is logged", () => {
  const secrets = /chago|always-wonder|ling-pass|keep-silent|lingling/;
  const host = "https://ling-user:ling-pass@omu.co/edge?token=chago";
  const apiKey = "omu/kwong/always-wonder";

  const recorded = () => {
    const lines: string[] = [];
    for (const level of ["trace", "log", "warn", "error"] as const) {
      vi.spyOn(fhLog, level).mockImplementation((...args: any[]) => {
        for (const a of args) {
          const cause = a?.cause;
          lines.push(`${level} ${a} ${JSON.stringify(a)} ${cause} ${cause?.input ?? ""}`);
        }
      });
    }
    return lines;
  };
  const failingFetch = vi.fn(async (url: any) => {
    // as undici does for a URL it cannot parse
    throw new TypeError(`Failed to parse URL from ${url}`, {
      cause: Object.assign(new TypeError("Invalid URL"), { input: String(url) }),
    });
  });

  it("does not have the query, the user or the API key of a URL when streaming", () => {
    const lines = recorded();
    const provider = FeatureHubEventSourceClient.eventSourceProvider;
    const source: any = { addEventListener: () => {}, close: () => {} };
    FeatureHubEventSourceClient.eventSourceProvider = () => source;
    try {
      const config = new EdgeFeatureHubConfig(host, apiKey);
      const client = new FeatureHubEventSourceClient(config, config.repository() as any);
      client.init();
      source.onerror?.({ type: "error", target: { url: "https://omu.co/?token=chago" } });
      client.close();
      config.close();
    } finally {
      FeatureHubEventSourceClient.eventSourceProvider = provider;
    }
    expect(lines.join("\n")).toContain("https://omu.co");
    expect(lines.join("\n")).not.toMatch(secrets);
  });

  it("does not have them when polling, or in the error of a failed request", async () => {
    const lines = recorded();
    vi.stubGlobal("fetch", failingFetch);
    class Polling extends PollingBase {
      constructor() {
        super(
          `${host}&apiKey=${apiKey}`,
          5000,
          async () => "sha",
          {},
          () => {},
        );
      }
    }
    const error = await new Polling().poll().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(`${error} ${error.cause?.input}`).not.toMatch(secrets);
    expect(lines.join("\n")).toContain("https://omu.co");
    expect(lines.join("\n")).not.toMatch(secrets);
  });

  it.each<["restActive" | "streaming"]>([["restActive"], ["streaming"]])(
    "does not have them when the host is not a valid URL, nor has the error (%s)",
    async (mode) => {
      const lines = recorded();
      const providers = {
        source: FeatureHubEventSourceClient.eventSourceProvider,
        polling: FeatureHubPollingClient.pollingClientProvider,
      };
      FeatureHubEventSourceClient.eventSourceProvider = (url) => new URL(url) as any;
      FeatureHubPollingClient.pollingClientProvider = (_options, url) => new URL(url) as any;
      const invalid = () => {
        const config = new EdgeFeatureHubConfig(host.replace("omu.co", "omu co"), apiKey);
        return mode === "streaming" ? config.streaming() : config.restActive(60000);
      };
      const configs = [invalid(), invalid()] as const;
      try {
        await configs[0].newContext().build(); // logs why it failed
        let error: any;
        try {
          configs[1].init();
        } catch (e) {
          error = e;
        }
        expect(error).toBeInstanceOf(InvalidConfigurationError);
        expect(`${error} ${error.cause} ${error.input}`).not.toMatch(secrets);
        expect(lines.join("\n")).toContain("the FeatureHub URL is not valid");
        expect(lines.join("\n")).not.toMatch(secrets);
      } finally {
        configs.forEach((config) => config.forceClose());
        FeatureHubEventSourceClient.eventSourceProvider = providers.source;
        FeatureHubPollingClient.pollingClientProvider = providers.polling;
      }
    },
  );

  it.each([
    "omu.co/edge?token=chago", // the scheme is easily forgotten
    "ling-user:ling-pass@omu.co/edge",
    "//ling-user:ling-pass@omu.co/edge",
    "http://ling-user:ling-pass/edge", // and so is the host after a password, which is then the port
    "http://ling-user:ling-pass@omu co/edge",
    "http://ling-user:1/ling-pass@omu.co/edge", // the password's start is a valid port, and its rest is the path
    "http://ling-user:1/ling-pass?chago@omu.co/edge", // or its rest is split by a ? or #
    "http://ling-user:1/ling-pass#chago@omu.co/edge",
    "http://ling-user:1/ling-pass%40omu.co/edge",
    "ling-user://ling-pass/edge", // the password is taken for the host name
    "//ling-pass/edge",
    "http:/ling-user:ling-pass@omu.co/edge", // both are taken for http://
    "http:ling-user:ling-pass@omu.co/edge",
    "http://ling-pass%C3%A9/edge", // a parser decodes the host name
    "http://ling-pass%41.co/edge",
    "\u0001 http://ling-pass%41.co/edge", // a parser takes out what comes before the scheme
    "//ling-pass%41.co/edge",
    "http://ling-pass%40omu.co/edge",
  ])("does not have them for the host %s", async (wrong) => {
    const lines = recorded();
    vi.stubGlobal("fetch", failingFetch);
    const provider = FeatureHubEventSourceClient.eventSourceProvider;
    FeatureHubEventSourceClient.eventSourceProvider = (url) =>
      ({ url: new URL(url), addEventListener: () => {}, close: () => {} }) as any;
    const polling = new EdgeFeatureHubConfig(wrong, apiKey).restActive(0);
    const streaming = new EdgeFeatureHubConfig(wrong, apiKey).streaming();
    const snapshot = featureSnapshotConfig({ url: wrong, intervalMs: 0 });
    try {
      // some of them wait for features that never come
      for (const config of [polling, streaming, snapshot]) {
        config
          .newContext()
          .build()
          .catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.join("\n")).not.toMatch(secrets);
    } finally {
      [polling, streaming, snapshot].forEach((config) => config.forceClose());
      FeatureHubEventSourceClient.eventSourceProvider = provider;
    }
  });

  it("still takes a % in a user name, password, path and query", () => {
    for (const url of [
      "http://ling%40omu:ling%2Fpass@omu.co/a%20b?token=%41",
      "http://omu.co?token=ling@%41",
    ]) {
      expect(parseUrl(url).hostname).toBe("omu.co");
    }
    expect(() => parseUrl("http://ling@omu%41.co")).toThrow(InvalidConfigurationError);
  });

  it("makes no request to a host name with a % in it, whatever comes before the scheme", async () => {
    const fetched = vi.fn(() => Promise.resolve(new Response("[]")));
    for (const url of ["\u0001http://omu%41.co/edge", "//omu%41.co/edge", "\\\\omu%41.co/edge"]) {
      const { error } = (await fetchUrl(fetched as typeof fetch, url, {})) as { error: unknown };
      expect(error).toBeInstanceOf(InvalidConfigurationError);
    }
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each(["", "/", "//", "///", "\\", "\\\\", "/\\", "\\/", "//\\/"])(
    "makes no request to one after http: and %j",
    async (slashes) => {
      const fetched = vi.fn(() => Promise.resolve(new Response("[]")));
      await fetchUrl(fetched as typeof fetch, `http:${slashes}omu%41/edge`, {});
      expect(fetched).not.toHaveBeenCalled();
      await fetchUrl(fetched as typeof fetch, `http:${slashes}omu.co/%41`, {});
      expect(fetched).toHaveBeenCalledOnce();
    },
  );

  it("makes a request to a URL that has a % and no host name", async () => {
    const result = await fetchUrl(fetch, "data:,%5B%5D", {});
    expect("response" in result && (await result.response.json())).toEqual([]);
  });

  // a browser takes them as being on the page's own host
  it("makes requests to a relative URL", async () => {
    const urls: string[] = [];
    const fetched = ((url: string) => {
      urls.push(url);
      return Promise.resolve(new Response("[]", { status: 200 }));
    }) as typeof fetch;
    vi.stubGlobal("fetch", fetched);
    const provider = FeatureHubEventSourceClient.eventSourceProvider;
    FeatureHubEventSourceClient.eventSourceProvider = (url) => {
      urls.push(url);
      return { addEventListener: () => {}, close: () => {} } as any;
    };
    const configs = [
      featureSnapshotConfig({ url: "/api/50%25/features", intervalMs: 0, fetch: fetched }),
      new EdgeFeatureHubConfig("/omu", "default/ling*kwong").streaming(),
    ];
    try {
      configs.forEach((config) => config.init());
      await vi.waitFor(() => expect(urls.length).toBe(2));
      expect(urls.map((url) => url.split("?")[0]).sort()).toEqual([
        "/api/50%25/features",
        "/omu/features/default/ling*kwong",
      ]);
    } finally {
      configs.forEach((config) => config.forceClose());
      FeatureHubEventSourceClient.eventSourceProvider = provider;
    }
  });

  it("does not have them when updating a feature of a host that is not a valid URL", async () => {
    const url = `${host.replace("omu.co", "omu co")}/features/${apiKey}/kwong_pastry`;
    const error = await new FeaturePostUpdater().post(url, {}).catch((e) => e);
    expect(error).toBeInstanceOf(InvalidConfigurationError);
    expect(`${error} ${error.cause} ${error.input}`).not.toMatch(secrets);
  });

  it("does not have them when the answer is an error page that repeats the URL", () => {
    let error: unknown;
    try {
      PollingBase.decodeEnvironments("/?apiKey=chago");
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toMatch(secrets);
  });

  const feature1 = { id: "1", key: "tofu", version: 1, type: "STRING", value: "x", l: false };
  it.each([
    ["in place of a feature", "/?apiKey=chago"],
    ["as its type", { ...feature1, type: "/?apiKey=chago" }],
    ["as its version", { ...feature1, version: "/?apiKey=chago" }],
    ["as its key", { ...feature1, key: { url: "/?apiKey=chago" } }],
    ["as its key, as text", { ...feature1, key: "https://omu.co/?apiKey=chago" }],
    ...["id", "version", "type", "value", "l"].map((missing): [string, unknown] => [
      `as its key, with no ${missing}`,
      { ...feature1, key: "https://omu.co/?apiKey=chago", [missing]: undefined },
    ]),
    ["as its id", { ...feature1, id: "/?apiKey=chago" }],
    ["as its value", { ...feature1, value: "/?apiKey=chago" }],
    ["as its lock", { ...feature1, l: "/?apiKey=chago" }],
  ])("does not have a URL that is in the answer %s", (_where, item) => {
    const lines = recorded();
    new ClientFeatureRepository().notify(SSEResultState.Features, [feature1, item], "polling");
    new ClientFeatureRepository().notify(SSEResultState.Feature, item, "streaming");
    expect(lines.join("\n")).toContain("tofu");
    expect(lines.join("\n")).not.toMatch(secrets);
  });

  it.each(["features", "feature", "config"])(
    "does not have what a stream sent as its %s, if it cannot be read",
    (event) => {
      const lines = recorded();
      const provider = FeatureHubEventSourceClient.eventSourceProvider;
      const listeners = new Map<string, (e: unknown) => void>();
      const source: any = {
        addEventListener: (name: string, listener: any) => listeners.set(name, listener),
        close: () => {},
      };
      FeatureHubEventSourceClient.eventSourceProvider = () => source;
      try {
        const config = new EdgeFeatureHubConfig(host, apiKey);
        const client = new FeatureHubEventSourceClient(config, config.repository() as any);
        client.init();
        listeners.get(event)!({ data: "/?apiKey=chago" });
        client.close();
        config.close();
      } finally {
        FeatureHubEventSourceClient.eventSourceProvider = provider;
      }
      expect(lines.join("\n")).toContain("Failed to understand");
      expect(lines.join("\n")).not.toMatch(secrets);
    },
  );

  it("does not have the text that came with an HTTP status, which can repeat the URL", async () => {
    const lines = recorded();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 503,
        statusText: "no answer for /?token=chago",
        headers: new Headers(),
        text: async () => "",
      })),
    );
    class Polling extends PollingBase {
      constructor() {
        super(
          "https://omu.co",
          5000,
          async () => "sha",
          {},
          () => {},
        );
      }
    }
    const error = await new Polling().poll().catch((e) => e);
    expect(String(error)).toContain("503");
    expect(String(error)).not.toMatch(secrets);
    await new FeaturePostUpdater().post("https://omu.co/pastry", { value: true }, {} as any);
    expect(lines.join("\n")).toContain("503");
    expect(lines.join("\n")).not.toMatch(secrets);
  });

  it.each(["version", "type"])(
    "does not have a URL that is the key of a snapshot's feature with no %s",
    async (missing) => {
      const lines = recorded();
      const item = { ...feature1, key: "https://omu.co/?apiKey=chago", [missing]: undefined };
      const config = featureSnapshotConfig({
        url: "https://omu.co/features",
        intervalMs: 0,
        fetch: async () => new Response(JSON.stringify([item])),
      });
      await config.newContext().build();
      config.close();
      expect(lines.join("\n")).toContain("not a feature snapshot");
      expect(lines.join("\n")).not.toMatch(secrets);
    },
  );

  it("does not have the user's context when a snapshot request fails", async () => {
    const lines = recorded();
    const config = featureSnapshotConfig({
      url: "/features?token=chago",
      intervalMs: 0,
      fetch: failingFetch as any,
    });
    await config.newContext().userKey("lingling").build();
    config.close();
    expect(lines.join("\n")).toContain("failed to fetch the feature snapshot");
    expect(lines.join("\n")).not.toMatch(secrets);
  });

  it("does not have them, or the application's headers, when updating a feature", async () => {
    const lines = recorded();
    vi.stubGlobal("fetch", failingFetch);
    await new FeaturePostUpdater().post(
      `https://omu.co/features/${apiKey}/pastry?token=chago`,
      { value: true },
      { extraHeaders: () => ({ authorization: "keep-silent" }) } as any,
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toMatch(secrets);
  });
});

// featurehub-protocol.yaml featurehub_edge.polling.body
it("polls again after a 236 whose body cannot be read, and stops after one that can", async () => {
  const stale = vi.fn();
  class Polling extends PollingBase {
    constructor() {
      super("https://omu.co/features?apiKey=a", 5000, async () => "sha", {}, stale);
    }
  }
  const bodies = ["<html>", JSON.stringify([{ id: "e", features: [] }])];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 236,
      headers: new Headers(),
      text: async () => bodies.shift(),
    })),
  );
  const polling = new Polling();
  await expect(polling.poll()).rejects.toThrow();
  expect(polling.stopped).toBe(false);
  expect(polling.environmentStale).toBe(false);
  await polling.poll();
  expect(stale).toHaveBeenCalledTimes(1);
  expect(polling.environmentStale).toBe(true);
});

it("a wait for readiness ends when the config is closed", async () => {
  const config = new EdgeFeatureHubConfig();
  const started = Date.now();
  const waiting = config.waitForReady(3000);
  config.close();
  expect(await waiting).toBe(Readyness.NotReady);
  expect(Date.now() - started).toBeLessThan(1000);
});
