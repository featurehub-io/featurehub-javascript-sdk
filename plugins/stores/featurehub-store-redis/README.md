# featurehub-store-redis

Redis-backed feature state store for the [FeatureHub](https://featurehub.io) JavaScript SDK.

In a multi-instance Node.js deployment (containers, serverless, horizontally-scaled services)
each process normally maintains its own in-memory feature state, populated independently from
FeatureHub. This plugin bridges that gap: every instance shares a single Redis-cached copy of
the feature state, so that updates from FeatureHub are visible across all processes shortly
after they arrive on any one of them, without every instance needing its own persistent
connection to FeatureHub. Also, if a connection temporarily fails to FeatureHub, as long as Redis is available
then updates will keep arriving.

**Note** This is a standard format across the SDKs that support Redis, all languages will be able to use the same Redis backing store and set of keys.

**Node.js only.** Requires Node.js ≥ 20.

---

## Installation

```bash
npm install featurehub-store-redis
# or
pnpm add featurehub-store-redis
```

The `redis` package (v5) and `featurehub-javascript-core-sdk` are peer dependencies.

---

## Usage

### Connect via URL

```typescript
import { EdgeFeatureHubConfig } from "featurehub-javascript-node-sdk";
import { RedisSessionStoreUrl } from "featurehub-store-redis";

const fhConfig = new EdgeFeatureHubConfig(edgeUrl, apiKey);

const store = new RedisSessionStoreUrl("redis://localhost:6379", fhConfig);

await fhConfig.init();
```

### Connect via client options (TLS, auth, etc.)

```typescript
import { RedisSessionStoreClient } from "featurehub-store-redis";

const store = new RedisSessionStoreClient(
  {
    socket: { host: "redis.internal", port: 6380, tls: true },
    password: process.env.REDIS_PASSWORD,
  },
  fhConfig,
);
```

### Connect to a Redis Cluster

```typescript
import { RedisSessionStoreCluster } from "featurehub-store-redis";

const store = new RedisSessionStoreCluster(
  {
    rootNodes: [
      { host: "redis-node-1", port: 6379 },
      { host: "redis-node-2", port: 6379 },
    ],
  },
  fhConfig,
  { delay },
);
await store.init();
```

Call `store.close()` during graceful shutdown. It stops the refresh timer, deregisters the listener, and
disconnects from Redis once the updates already received are written. A closed store cannot be used again.

### Read-only: features from Redis alone

A process can get its features from Redis without connecting to FeatureHub at all: one that is short-lived or one of
many, that is not allowed to reach FeatureHub, or whose Redis user may only read. Create the config with
`EdgeFeatureHubConfig.readOnly`, and then the store as usual:

```typescript
import { EdgeFeatureHubConfig } from "featurehub-javascript-node-sdk";
import { RedisSessionStoreUrl } from "featurehub-store-redis";

const fhConfig = EdgeFeatureHubConfig.readOnly("<client-evaluated API key>");
new RedisSessionStoreUrl("redis://localhost:6379", fhConfig, { refreshTimeout: 5 });

await fhConfig.waitForReady();
```

**Something else has to keep Redis up to date**: at least one process connected to FeatureHub with a store that is not
read-only, for the same environment, `prefix` and Redis. It can use any FeatureHub SDK that has a Redis store.

- The API key must be client-evaluated (contain a `*`). It names the environment, and is sent nowhere. Without one in
  code, `FEATUREHUB_CLIENT_API_KEY` is used. `FEATUREHUB_EDGE_URL`, `FEATUREHUB_SERVER_API_KEY` and the connection mode
  are not.
- Redis is checked for changes every `refreshTimeout` seconds, **5 by default** here. That is how long a change takes to
  arrive.
- It only ever reads. A Redis user allowed `+get +mget`, and what connecting needs (`+hello`), is enough.
- If Redis is empty or cannot be reached at the start, `init()` does not fail: the store keeps trying, and the config
  becomes ready once there are features. If that happens later, or Redis loses the features, those already loaded stay.
- Closing the config closes the store.
- If you also use a local YAML store, Redis's features replace its features, whichever you create first.

---

## Options

All three classes accept an optional `RedisSessionStoreOptions` object as their last argument.

| Option             | Type     | Default        | Description                                                                                                                            |
| ------------------ | -------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `prefix`           | `string` | `"featurehub"` | Prefix for all Redis keys written by this store. Change this if multiple environments or applications share the same Redis instance.   |
| `backoffTimeout`   | `number` | `500`          | Milliseconds to wait before retrying a write that conflicted with another process's, or that was interrupted by losing the connection. |
| `retryUpdateCount` | `number` | `10`           | Maximum number of write attempts before giving up on it.                                                                               |
| `refreshTimeout`   | `number` | `300`          | How often (in seconds) the store polls Redis for changes made by other instances. The default is `5` with a read-only config.          |
| `delayInit`        | `boolean | `false`        | Whether to delay calling `init()` or do it in the constructor in the background                                                        |

```typescript
const store = new RedisSessionStoreUrl("redis://localhost:6379", fhConfig, {
  prefix: "myapp",
  refreshTimeout: 60, // check for external changes every minute
  backoff_timeout: 200, // faster retry on conflict
});
```

---

## Lifecycle

```
new RedisSessionStoreUrl(url, fhConfig, options)
        │
        ▼
await store.init()   ← connects to Redis, loads cached state into repository,
        │              starts periodic refresh timer. This is done implicitly unless delayInit is `true`.
        │
  [application runs]
        │
store.close()        ← stops refresh timer, deregisters feature listener, disconnects from Redis
```

`store.connected` returns `true` while the store is initialised and the Redis client reports
the connection as ready, so it is `false` while the client is reconnecting.

### Losing the connection

`init()` fails if Redis cannot be reached. When the constructor calls it for you, the failure is logged and your
application carries on with the features from FeatureHub; call `init()` to try again. After that, if the
connection drops, the store logs the error and the Redis client reconnects. Updates received meanwhile are
written once it has. If Redis comes back without the features, the next update from FeatureHub writes them:
the periodic refresh, and the one on reconnecting, only read. The exception is a Redis that has had no features since
the store started: if FeatureHub's complete set could not be written to it, each refresh tries again. If the store is closed while the connection is down, it
disconnects at once (within 5 seconds for a cluster), and updates that are waiting are not written.

---

## How it works

The store registers itself as a `RawUpdateFeatureListener` on the FeatureHub repository. Whenever
the repository receives a feature update from FeatureHub (via SSE streaming or polling), the store
writes the updated state to Redis. On startup it reads whatever is already in Redis and loads it
into the repository immediately, so the first request can be served without waiting for FeatureHub
to push an update.

A periodic refresh timer (default every 5 minutes) compares the SHA-256 fingerprint stored in
Redis against the last-known fingerprint. If they differ, another instance has written newer
state and the local repository is reloaded from Redis.

Create the store before the config connects to FeatureHub. It follows FeatureHub's updates from the moment it is
created (or, with `delayInit`, from when you call `init()`), so it does not matter if FeatureHub answers before
Redis has connected: the features are written once it has. FeatureHub may only send its complete set once, so a
store created later could miss it. It never writes a single feature to an empty Redis, as another process
would take that for the complete set; it waits until it has one.

Only FeatureHub's features are written, not those of another store, such as a local YAML file.

### Optimistic locking

For single-node Redis (`RedisSessionStoreUrl` and `RedisSessionStoreClient`), writes use
`WATCH` / `MULTI` / `EXEC` to prevent lost updates when multiple instances write concurrently.
If the `WATCH` is invalidated by a competing write, the store backs off and retries (up to 10
times by default). Each attempt reads Redis and merges by keeping the higher-versioned copy of each
feature, so no update from any instance is silently dropped.

Features deleted from FeatureHub are removed from Redis. That includes any deleted while no instance was
running: when FeatureHub sends its complete set, the features this instance last saw in Redis that are not
in it are removed. A feature another instance has added since is kept.

For Redis Cluster (`RedisSessionStoreCluster`), `WATCH` and transactions are not available
across cluster slots, so the store reads, merges and falls back to sequential `SET` calls without optimistic
locking.

### API keys

The store refuses to initialise without an API key, as the Redis keys are named by its environment.

The store refuses to initialise when the FeatureHub config uses **server-evaluated** API keys
(keys without a `*`). Because server-evaluated feature state is computed per-context on the
FeatureHub server, caching it in a shared store would cause one user's evaluated flags to
bleed into another user's request. Only **client-evaluated** keys (containing `*`) are safe
to share this way.

### Redis key layout

Two keys are written per environment:

| Key                            | Contents                                                     |
| ------------------------------ | ------------------------------------------------------------ |
| `{prefix}_{environmentId}`     | JSON array of `FeatureState` objects                         |
| `{prefix}_{environmentId}_sha` | SHA-256 fingerprint of the above (used for change detection) |

The default prefix is `featurehub`.

---

## License

MIT
