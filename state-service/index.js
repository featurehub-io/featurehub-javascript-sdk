// Keeps an environment's features in Redis up to date with FeatureHub, for applications that only read them from there,
// such as those using the FeatureHub PHP SDK.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

import {
  defaultEdgeTypeProviderConfig,
  EdgeFeatureHubConfig,
  EdgeType,
  Readyness,
} from "featurehub-javascript-node-sdk";
import { RedisSessionStoreClient } from "featurehub-store-redis";

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    console.error(`the environment variable ${name} is required`);
    process.exit(1);
  }
  return value;
}

// The URL can hold the username and password, and rediss:// connects with TLS. The rest is for what a URL cannot hold,
// or is best kept out of it
function redisOptions() {
  const url = required("FEATUREHUB_REDIS_URL");
  const options = { url };
  const username = process.env["FEATUREHUB_REDIS_USERNAME"];
  const password = process.env["FEATUREHUB_REDIS_PASSWORD"];
  if (username) options.username = username;
  if (password) options.password = password;

  const files = {
    ca: process.env["FEATUREHUB_REDIS_TLS_CA_FILE"],
    cert: process.env["FEATUREHUB_REDIS_TLS_CERT_FILE"],
    key: process.env["FEATUREHUB_REDIS_TLS_KEY_FILE"],
  };
  const given = Object.entries(files).filter(([, file]) => file);
  if (given.length > 0) {
    if (!url.startsWith("rediss://")) {
      console.error(
        "the FEATUREHUB_REDIS_TLS_ variables need a FEATUREHUB_REDIS_URL that starts with rediss://",
      );
      process.exit(1);
    }
    options.socket = Object.fromEntries(given.map(([name, file]) => [name, readFileSync(file)]));
  }
  return options;
}

const apiKey = required("FEATUREHUB_CLIENT_API_KEY");
if (/[\s,]/.test(apiKey)) {
  console.error("FEATUREHUB_CLIENT_API_KEY must be a single API key: run a service for each");
  process.exit(1);
}
if (!apiKey.includes("*")) {
  console.error(
    "FEATUREHUB_CLIENT_API_KEY must be a client evaluated API key (one containing a *)",
  );
  process.exit(1);
}

const config = new EdgeFeatureHubConfig(required("FEATUREHUB_EDGE_URL"), apiKey);
// Passive polling only asks FeatureHub again when a feature is read, and nothing here reads one. An interval of 0 asks once
if (
  config.edgeType === EdgeType.REST_PASSIVE ||
  (config.edgeType === EdgeType.REST_ACTIVE &&
    !defaultEdgeTypeProviderConfig.defaultTimeoutInMilliseconds)
) {
  console.error(
    "FEATUREHUB_CONNECT_TYPE must be streaming, or active with an interval of more than 0 in FEATUREHUB_CONNECT_INTERVAL",
  );
  process.exit(1);
}

const store = new RedisSessionStoreClient(redisOptions(), config, {
  prefix: process.env["FEATUREHUB_REDIS_PREFIX"] || "featurehub",
  delayInit: true,
});

// The features that were already in Redis make the config ready, but only FeatureHub's own mean it can be reached
let heardFromFeatureHub = false;
config.repository().registerRawUpdateFeatureListener({
  connected: true,
  processUpdates(_features, source) {
    if (source !== "redis-store") heardFromFeatureHub = true;
  },
  processUpdate() {},
  deleteFeature() {},
  configChanged() {},
  close() {},
});

try {
  // before connecting to FeatureHub, so that the store sees the first features
  await store.init();
} catch (e) {
  console.error("cannot connect to Redis", e);
  process.exit(1);
}
// it streams, unless FEATUREHUB_CONNECT_TYPE or FEATUREHUB_CONNECT_INTERVAL say otherwise
config.init();

const server = createServer((_req, res) => {
  const healthy = heardFromFeatureHub && config.readyness === Readyness.Ready && store.connected;
  res
    .writeHead(healthy ? 200 : 503, { "content-type": "text/plain" })
    .end(healthy ? "ok" : "not ready");
}).listen(Number(process.env["PORT"] || 8098), () =>
  console.log("keeping FeatureHub features in Redis"),
);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    config.close();
    store.close();
    server.close();
    server.closeAllConnections();
    // not process.exit() here: the store is still writing the updates it has received, and the process ends once it has.
    // This is for a Redis that does not answer, and is within the 10 seconds Docker allows
    setTimeout(() => process.exit(1), 8000).unref();
  });
}
