import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type ContextRecord,
  EdgeFeatureHubConfig,
  FeatureHubEventSourceClient,
  FeatureHubPollingClient,
  type FeaturesFunction,
  FeatureUpdater,
  PollingBase,
  type RestOptions,
  snapshotRequestUrl,
  webCryptoHexHash,
} from "../index";

// Every SDK sends exactly these URLs, as a cache in front of FeatureHub keys on them (featurehub-protocol.yaml
// featurehub_edge.request_url). The file is a copy of featurehub-sdk-docs specs/fixtures/request_urls.json.
interface EdgeCase {
  name: string;
  host: string;
  api_keys: Array<string>;
  context: ContextRecord;
  poll: string;
  stream?: string;
  browser_stream?: string;
  feature_key?: string;
  update?: string;
}

const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/request_urls.json", import.meta.url), "utf8"),
) as {
  edge: Array<EdgeCase>;
  snapshot: Array<{ name: string; url: string; context: ContextRecord; request: string }>;
};

class TestPolling extends PollingBase {
  constructor(options: RestOptions, url: string, frequency: number, callback: FeaturesFunction) {
    super(url, frequency, webCryptoHexHash, options, callback);
  }
}

describe("request URLs", () => {
  const pollingProvider = FeatureHubPollingClient.pollingClientProvider;
  const eventSourceProvider = FeatureHubEventSourceClient.eventSourceProvider;
  let urls: Array<string>;

  beforeEach(() => {
    urls = [];
    FeatureHubPollingClient.pollingClientProvider = (options, url, frequency, callback) =>
      new TestPolling(options, url, frequency, callback);
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response("[]");
    });
    vi.stubGlobal(
      "EventSource",
      class {
        constructor(url: string) {
          urls.push(url);
        }
        addEventListener() {}
        close() {}
      },
    );
  });

  afterEach(() => {
    FeatureHubPollingClient.pollingClientProvider = pollingProvider;
    FeatureHubEventSourceClient.eventSourceProvider = eventSourceProvider;
    vi.unstubAllGlobals();
  });

  async function requested(c: EdgeCase, streaming: boolean): Promise<string | undefined> {
    const config = new EdgeFeatureHubConfig(c.host, c.api_keys[0]!);
    c.api_keys.slice(1).forEach((key) => config.apiKey(key));
    if (streaming) config.streaming();
    else config.restActive(0);
    const context = config.newContext();
    context.attributes = c.context;
    void context.build();
    await vi.waitFor(() => expect(urls.length).toBeGreaterThan(0));
    config.forceClose();
    return urls[0];
  }

  it.each(vectors.edge)("polling: $name", async (c) => {
    expect(await requested(c, false)).toBe(c.poll);
  });

  it.each(vectors.edge.filter((c) => c.stream))("streaming: $name", async (c) => {
    FeatureHubEventSourceClient.eventSourceProvider = (url) => {
      urls.push(url);
      return { addEventListener: () => {}, close: () => {} } as any;
    };
    expect(await requested(c, true)).toBe(c.stream);
  });

  it.each(vectors.edge.filter((c) => c.browser_stream))(
    "streaming in a browser: $name",
    async (c) => {
      expect(await requested(c, true)).toBe(c.browser_stream);
    },
  );

  it.each(vectors.edge.filter((c) => c.update))("updating: $name", async (c) => {
    const config = new EdgeFeatureHubConfig(c.host, c.api_keys[0]!);
    await new FeatureUpdater(config).updateKey(c.feature_key!, { lock: true });
    expect(urls).toEqual([c.update]);
  });

  it.each(vectors.snapshot)("snapshot client: $name", (c) => {
    expect(snapshotRequestUrl(c.url, c.context)).toBe(c.request);
  });
});
