import { inspect } from "node:util";

import { EdgeFeatureHubConfig, fhLog } from "featurehub-javascript-core-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  RedisSessionStoreClient,
  RedisSessionStoreCluster,
  RedisSessionStoreUrl,
} from "../redis_session_store";

// featurehub-protocol.yaml featurehub_edge.request_url.in_logs
describe("a Redis URL that is not valid", () => {
  const url = "redis://ling:always-wonder@omu.co:kwong";
  const config = () => new EdgeFeatureHubConfig("http://localhost", "lingling/kwong/ling*orm");
  const options = { delayInit: true, retryUpdateCount: 1, backoffTimeout: 1 };
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["a URL", () => new RedisSessionStoreUrl(url, config(), options)],
    ["client options", () => new RedisSessionStoreClient({ url }, config(), options)],
  ])("is refused without its password in the error (%s)", (_name, create) => {
    let error: unknown;
    try {
      create();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error)).toContain("Redis");
    expect(inspect(error)).not.toContain("always-wonder");
  });

  it("does not have its password logged for a cluster", async () => {
    const logged: string[] = [];
    for (const level of ["trace", "log", "warn", "error"] as const) {
      vi.spyOn(fhLog, level).mockImplementation((...a: unknown[]) => void logged.push(inspect(a)));
    }
    try {
      const store = new RedisSessionStoreCluster({ rootNodes: [{ url }] }, config(), options);
      await store.init();
      store.close();
    } catch (e) {
      logged.push(inspect(e));
    }
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toContain("always-wonder");
  });
});
