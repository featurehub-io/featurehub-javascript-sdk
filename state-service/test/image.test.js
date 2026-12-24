// Runs the image given in STATE_SERVICE_IMAGE against a real Redis, with a stand-in for FeatureHub Edge that streams the
// features each test wants. It needs Docker. The containers and network it creates are removed at the end.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const image = process.env.STATE_SERVICE_IMAGE || "featurehub/state-service:test";
const redisImage = "redis:7.2-alpine";
const name = `fh-state-service-test-${process.pid}`;
const redis = `${name}-redis`;
const environmentId = "kwong-pastry";
const apiKey = `omu/${environmentId}/always*wonder`;
const password = "keep silent/@lingling";

const run = promisify(execFile);
const docker = async (...args) => (await run("docker", args)).stdout.trim();
const redisCli = (...args) =>
  docker("exec", "-e", `REDISCLI_AUTH=${password}`, redis, "redis-cli", ...args);

const feature = (key, version = 1) => ({
  id: `id-${key}`,
  key,
  version,
  type: "BOOLEAN",
  value: true,
  l: false,
});

let features = [feature("ling"), feature("orm")];
let edgeIsUp = true;
const streams = new Set();
const event = (type, data) =>
  `id: ${Date.now()}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const send = (type, data) => streams.forEach((stream) => stream.write(event(type, data)));

const edge = createServer((req, res) => {
  if (!edgeIsUp) {
    // not a 503, after which the SDK can wait 30 seconds before it tries again
    req.socket.destroy();
    return;
  }
  if (decodeURIComponent(req.url.split("?")[0]) !== `/features/${apiKey}`) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(event("features", features));
  streams.add(res);
  res.on("close", () => streams.delete(res));
});

async function eventually(what, check) {
  let error;
  for (let i = 0; i < 100; i++) {
    try {
      return await check();
    } catch (e) {
      error = e;
      await sleep(200);
    }
  }
  throw new Error(`gave up waiting: ${what}`, { cause: error });
}

const stored = async () => {
  const raw = await redisCli("--raw", "get", `featurehub_${environmentId}`);
  return raw ? JSON.parse(raw).map((f) => `${f.key}:${f.version}`) : [];
};
const storedBecomes = (expected) =>
  eventually(`Redis to hold ${expected}`, async () =>
    assert.deepEqual((await stored()).sort(), expected),
  );

let port;
const health = async () => (await fetch(`http://127.0.0.1:${port}/`)).status;

const becomesReady = () =>
  eventually("the service to be ready", async () => assert.equal(await health(), 200));

async function start(waitUntilReady = true) {
  await docker(
    ...["run", "-d", "--name", name, "--network", name, "--stop-timeout", "10"],
    ...["--add-host", "host.docker.internal:host-gateway", "-p", "127.0.0.1::8098"],
    ...["-e", `FEATUREHUB_EDGE_URL=http://host.docker.internal:${edge.address().port}`],
    ...["-e", `FEATUREHUB_CLIENT_API_KEY=${apiKey}`],
    ...["-e", `FEATUREHUB_REDIS_URL=redis://${redis}:6379`],
    ...["-e", `FEATUREHUB_REDIS_PASSWORD=${password}`],
    image,
  );
  port = (await docker("port", name, "8098")).split(":").pop();
  if (waitUntilReady) await becomesReady();
}

async function stop() {
  await docker("stop", name);
  const exitCode = await docker("inspect", "-f", "{{.State.ExitCode}}", name);
  await docker("rm", name);
  return exitCode;
}

before(async () => {
  await new Promise((resolve) => edge.listen(0, "0.0.0.0", resolve));
  await docker("network", "create", name);
  await docker(
    ...["run", "-d", "--name", redis, "--network", name, redisImage],
    ...["redis-server", "--requirepass", password],
  );
  await eventually("Redis to start", async () => assert.equal(await redisCli("ping"), "PONG"));
  await start();
});

after(async () => {
  try {
    await docker("logs", name).then(console.log, () => undefined);
    await docker("rm", "-f", name, redis);
    await docker("network", "rm", name);
  } finally {
    edge.close();
    edge.closeAllConnections();
  }
});

test("writes FeatureHub's features to Redis, with their sha", async () => {
  await storedBecomes(["ling:1", "orm:1"]);
  assert.match(await redisCli("--raw", "get", `featurehub_${environmentId}_sha`), /^[0-9a-f]{64}$/);
});

test("follows a feature that changes, one that is added and one that is deleted", async () => {
  send("feature", feature("ling", 2));
  await storedBecomes(["ling:2", "orm:1"]);
  send("feature", feature("tofu"));
  await storedBecomes(["ling:2", "orm:1", "tofu:1"]);
  send("delete_feature", feature("orm"));
  await storedBecomes(["ling:2", "tofu:1"]);
});

test("refills an emptied Redis with every feature at FeatureHub's next update", async () => {
  await redisCli("flushall");
  send("feature", feature("tofu", 2));
  await storedBecomes(["ling:2", "tofu:2"]);
});

test("is not ready while Redis is down, and recovers", async () => {
  await docker("stop", "-t", "1", redis);
  await eventually("the health check to fail", async () => assert.equal(await health(), 503));
  await docker("start", redis);
  await eventually("the health check to pass", async () => assert.equal(await health(), 200));
  send("feature", feature("ling", 3));
  await storedBecomes(["ling:3", "tofu:2"]);
});

test("stops cleanly, and removes what was deleted while it was not running", async () => {
  assert.equal(await stop(), "0");
  features = [feature("ling", 3), feature("fiona")];
  await start();
  await storedBecomes(["fiona:1", "ling:3"]);
});

test("is not ready until it hears from FeatureHub, whatever Redis already holds", async () => {
  await stop();
  edgeIsUp = false;
  await start(false);
  await eventually("the service to have started", async () => assert.equal(await health(), 503));
  await sleep(3000); // long enough to have loaded the features in Redis
  assert.equal(await health(), 503);
  assert.deepEqual((await stored()).sort(), ["fiona:1", "ling:3"]);
  edgeIsUp = true;
  await becomesReady();
});

test("refuses to start without what it needs", async () => {
  const fails = async (message, ...env) => {
    const args = env.flatMap((e) => ["-e", e]);
    await assert.rejects(docker("run", "--rm", ...args, image), (e) => {
      assert.equal(e.code, 1);
      assert.match(e.stderr, message);
      return true;
    });
  };
  await Promise.all([
    fails(/FEATUREHUB_CLIENT_API_KEY is required/),
    fails(/must be a client evaluated API key/, "FEATUREHUB_CLIENT_API_KEY=omu/chago/juad"),
    fails(/must be a single API key/, `FEATUREHUB_CLIENT_API_KEY=${apiKey},omu/chago/ju*ad`),
    fails(/must be a single API key/, `FEATUREHUB_CLIENT_API_KEY=${apiKey} omu/chago/ju*ad`),
    ...[
      ["FEATUREHUB_CONNECT_TYPE=passive", "FEATUREHUB_CONNECT_INTERVAL=30s"],
      ["FEATUREHUB_CONNECT_TYPE=active", "FEATUREHUB_CONNECT_INTERVAL=0"],
      ["FEATUREHUB_CONNECT_INTERVAL=0s"],
      ["FEATUREHUB_POLLING_INTERVAL=30s", "FEATUREHUB_POLLING_PASSIVE=true"],
    ].map((connection) =>
      fails(
        /must be streaming, or active with an interval/,
        `FEATUREHUB_CLIENT_API_KEY=${apiKey}`,
        "FEATUREHUB_EDGE_URL=http://edge.invalid",
        "FEATUREHUB_REDIS_URL=redis://redis.invalid",
        ...connection,
      ),
    ),
    fails(
      /rediss:\/\//,
      `FEATUREHUB_CLIENT_API_KEY=${apiKey}`,
      "FEATUREHUB_EDGE_URL=http://edge.invalid",
      "FEATUREHUB_REDIS_URL=redis://redis.invalid",
      "FEATUREHUB_REDIS_TLS_CA_FILE=/ca.pem",
    ),
  ]);
});
