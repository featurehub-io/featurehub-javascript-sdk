import { OpenFeature } from "@openfeature/server-sdk";
import {
  EdgeFeatureHubConfig,
  FeatureSnapshotEdgeService,
  FeatureValueType,
} from "featurehub-javascript-node-sdk";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FeatureHubProvider } from "../provider";

// featurehub-protocol.yaml single_context.asynchronous_resolution.own_wait, over real connections with no request
// timeout: the user's plan paid is never answered, or only in part, and gold is asked for all the same

describe("a plan that FeatureHub never answers for", () => {
  let server: Server;
  let url: string;
  let plans: string[];
  let partly: boolean;

  beforeEach(async () => {
    plans = [];
    server = createServer((req, res) => {
      const q = new URL(req.url!, "http://x").searchParams;
      const header = String(req.headers["x-featurehub"] ?? "");
      const plan = q.get("plan") ?? /plan=(\w+)/.exec(header)?.[1] ?? "none";
      plans.push(plan);
      const features = [
        { id: "1", key: "kwong_pastry", version: 1, type: FeatureValueType.String, value: plan },
      ];
      const own = req.url!.startsWith("/own");
      if (req.url!.startsWith("/features/")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          plan === "paid"
            ? partly
              ? "event: features\ndata: ["
              : "event: ack\ndata: {}\n\n"
            : `event: features\ndata: ${JSON.stringify(features)}\n\n`,
        );
      } else if (plan === "paid") {
        if (partly) {
          res.writeHead(200, { "content-type": "application/json" });
          res.write("[{");
        }
      } else {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(own ? { features } : [{ id: "env-ling", features }]));
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await OpenFeature.clearProviders();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  const ways: Record<string, (config: EdgeFeatureHubConfig) => unknown> = {
    streaming: (config) => config.streaming(),
    "active polling": (config) => config.restActive(60000),
    "passive polling": (config) => config.restPassive(60000),
    "polling once": (config) => config.restPassive(0),
    "a server of the application's own": (config) =>
      config.edgeServiceProvider(
        (repository) => new FeatureSnapshotEdgeService(repository, { url: `${url}/own` }),
      ),
  };

  it.each(Object.keys(ways).flatMap((way) => [[way, false] as const, [way, true] as const]))(
    "does not stop the next from being asked for: %s (answered in part: %s)",
    async (way, inPart) => {
      partly = inPart;
      const provider = new FeatureHubProvider({
        host: url,
        apiKey: "default/env-ling/lingorm",
        waitForReadyMs: 400,
        configFactory: (options) => {
          const config = new EdgeFeatureHubConfig(options.host, options.apiKey);
          ways[way]!(config);
          return config;
        },
      });
      await OpenFeature.setProviderAndWait("chago", provider);
      const client = OpenFeature.getClient("chago");
      const read = (plan: string) => client.getStringValue("kwong_pastry", "char-siu", { plan });
      expect(await read("free")).toBe("free");

      const values = await Promise.all(["paid", "paid", "gold", "gold"].map(read));

      expect(values).toEqual(["char-siu", "char-siu", "gold", "gold"]);
      expect(plans).toEqual(["none", "free", "paid", "gold"]);
    },
  );
});
