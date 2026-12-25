import { inspect } from "node:util";

import { EdgeFeatureHubConfig, fhLog } from "featurehub-javascript-core-sdk";
import { ErrorReply } from "redis";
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

// a server without the command, such as an old Redis given a user name, repeats what it was sent
describe("an error that Redis answers with", () => {
  const refusal = () =>
    new ErrorReply("ERR unknown command `AUTH`, with args beginning with: `ling`, `always-wonder`");
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["a config", () => new EdgeFeatureHubConfig("http://localhost", "lingling/kwong/ling*orm")],
    ["a read-only config", () => EdgeFeatureHubConfig.readOnly("lingling/kwong/ling*orm")],
  ])("is logged by its code alone, with %s", async (_name, create) => {
    const logged: string[] = [];
    for (const level of ["trace", "log", "warn", "error"] as const) {
      vi.spyOn(fhLog, level).mockImplementation((...a: unknown[]) => void logged.push(inspect(a)));
    }
    let failing = true;
    const listeners = new Map<string, (e: unknown) => void>();
    const client = {
      isOpen: false,
      connect: async () => {
        if (failing) throw refusal();
        client.isOpen = true;
      },
      get: async () => {
        throw refusal();
      },
      close: async () => {
        throw refusal();
      },
      destroy: () => void (client.isOpen = false),
      on: (name: string, listener: (e: unknown) => void) => listeners.set(name, listener),
    };
    const store = new RedisSessionStoreUrl("redis://unused", create(), {
      delayInit: true,
      retryUpdateCount: 1,
      backoffTimeout: 1,
    });
    (store as unknown as { _client: unknown })._client = client;

    await store.init().catch((e) => logged.push(inspect(e)));
    expect(logged.join("\n")).toContain("ERR");
    failing = false;
    await store.init();
    listeners.get("error")?.(refusal());
    store.close();
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(logged.join("\n")).not.toMatch(/always-wonder|AUTH/);
  });

  it("still says what went wrong if the connection failed", async () => {
    const config = new EdgeFeatureHubConfig("http://localhost", "lingling/kwong/ling*orm");
    const store = new RedisSessionStoreUrl("redis://unused", config, { delayInit: true });
    (store as unknown as { _client: unknown })._client = {
      isOpen: false,
      connect: async () => {
        throw new Error("connect ECONNREFUSED");
      },
      close: async () => {},
    };
    await expect(store.init()).rejects.toThrow("ECONNREFUSED");
    store.close();
  });
});
