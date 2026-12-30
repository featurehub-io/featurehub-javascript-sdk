import { createServer, type Server } from "node:http";
import { type Debugger, type Runtime, Session } from "node:inspector";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EdgeFeatureHubConfig, featureSnapshotConfig, fhLog } from "../index";

const TOKEN = "kwong-pastry-token";
const KEY = "lingling-kwong-secret";

// featurehub-protocol.yaml conformance stack-traces: an error reporter can record the variables of the functions an
// error is thrown in, with Node's debugger, as is done here
describe("the variables of the functions that throw an SDK's error", () => {
  let server: Server;
  let host: string;
  let respond: (request: { destroy(): void }) => [status: number, body: string] | undefined;
  let session: Session;
  let thrown: Set<string>;
  let secrets: string[];

  const send = <T>(method: string, params: object): T | undefined => {
    let result: T | undefined;
    session.post(method, params, (_e, r) => (result = r as T));
    return result;
  };
  const holdsSecret = (objectId: string, depth = 2): string[] =>
    (
      send<Runtime.GetPropertiesReturnType>("Runtime.getProperties", {
        objectId,
        ownProperties: true,
      })?.result ?? []
    ).flatMap(({ name, value }) => {
      if (typeof value?.value === "string") {
        return value.value.includes(TOKEN) || value.value.includes(KEY) ? [name] : [];
      }
      return depth > 0 && value?.type === "object" && value.objectId
        ? holdsSecret(value.objectId, depth - 1).map((inner) => `${name}.${inner}`)
        : [];
    });

  beforeEach(async () => {
    vi.spyOn(fhLog, "error").mockImplementation(() => {});
    vi.spyOn(fhLog, "log").mockImplementation(() => {});
    server = createServer((req, res) => {
      const [status, body] = respond(req.socket) ?? [];
      if (status === undefined) return;
      res.statusCode = status;
      res.end(body);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    thrown = new Set();
    secrets = [];
    const scripts = new Map<string, string>();
    session = new Session();
    session.connect();
    session.on("Debugger.scriptParsed", ({ params }) => scripts.set(params.scriptId, params.url));
    session.on("Debugger.paused", ({ params }) => {
      for (const frame of params.callFrames as Debugger.CallFrame[]) {
        const url = scripts.get(frame.location.scriptId) ?? "";
        if (!/packages\/(core|node)\//.test(url) || url.includes("__tests__")) continue;
        thrown.add(frame.functionName);
        for (const scope of frame.scopeChain) {
          if (scope.type !== "local" && scope.type !== "block") continue;
          for (const name of holdsSecret(scope.object.objectId!)) {
            secrets.push(`${frame.functionName}: ${name}`);
          }
        }
      }
    });
    session.post("Debugger.enable");
    session.post("Debugger.setPauseOnExceptions", { state: "all" });
  });

  afterEach(async () => {
    session.disconnect();
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });

  it.each<[string, typeof respond]>([
    ["an error status", () => [500, ""]],
    ["something that is not JSON", () => [200, "<html>"]],
    ["JSON of the wrong shape", () => [200, "{}"]],
    ["a lost connection", (socket) => void socket.destroy()],
  ])("do not have the API key or the URL's query, for %s", async (_name, answer) => {
    respond = answer;
    const polling = new EdgeFeatureHubConfig(`${host}?token=${TOKEN}`, `default/omu/${KEY}`);
    polling.restActive(0);
    await polling.newContext().userKey("ling").build();
    polling.forceClose();

    const snapshot = featureSnapshotConfig({ url: `${host}/s?token=${TOKEN}`, intervalMs: 0 });
    snapshot
      .newContext()
      .userKey("ling")
      .build()
      .catch(() => {}); // it waits for features that never come
    await vi.waitFor(() => expect([...thrown]).toContain("fetchSnapshot"));
    snapshot.forceClose();

    expect([...thrown]).toContain("poll");
    expect(secrets).toEqual([]);
  });
});
