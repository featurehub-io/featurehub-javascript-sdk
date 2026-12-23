---
"featurehub-javascript-core-sdk": minor
"featurehub-javascript-client-sdk": patch
"featurehub-javascript-node-sdk": minor
"featurehub-store-redis": minor
"featurehub-openfeature-common": patch
"featurehub-openfeature-web-sdk": patch
"featurehub-openfeature-node-sdk": patch
---

Follows FeatureHub protocol 1.12.0, feature store 1.5.1, rollout strategies 2.1.1 and feature snapshot protocol 2.4.0:

**One context's values are no longer given to another**

- `LocalSessionStore` keeps the features of each context apart when the API key is server-evaluated.
- `build()` for a context whose features are still being fetched waits for them, where it used to return at once. If fetching them failed, calling it again fetches them again.
- With a server-evaluated key and streaming, awaiting `build()` waits for the context's features. It returned before they arrived, so the next read had no value, or the one from before the change.
- With a server-evaluated key, `build()` waits for up to 10 seconds (`ServerEvalFeatureContext.featuresTimeoutMs`), whether polling or streaming. With active polling it waited for as long as FeatureHub returned errors, even after the config was closed.
- A `build()` overtaken by another change to the context waits for the newest change's features. It finished before they arrived, or never.
- With catch-and-release, changing the context discards the updates held for the previous one.
- `FeatureSnapshotStore` refuses to attach to a snapshot server that is sent the context.

**Features**

- A feature deleted and made again with the same key replaces the old one. It kept its old value until its version passed the old feature's.
- After a streaming event that cannot be read, Node reconnects without a `Last-Event-ID`, so that the lost change arrives.
- The snapshot client is ready again after going back to a context when another's request failed.
- A late delete of a feature no longer removes another made since with the same key, and a delete discards an update held back by catch-and-release for the feature.
- With passive polling, a refresh that fails after features have arrived is logged. The rejection was unhandled, which ended a Node process.
- With passive polling, reading a feature that is not held asks FeatureHub for features, at most once an interval, in the OpenFeature providers too. After a failed first request nothing asked again, so every feature stayed without a value.
- `FeatureSnapshotStore` follows a change of only a feature's lock.
- The OpenFeature providers emit `PROVIDER_CONFIGURATION_CHANGED` when a feature's value or lock changes without a new version, as a date rule does with a server-evaluated key.
- Building a context after its config is closed no longer connects to FeatureHub again.
- With catch-and-release, FeatureHub's first features are applied at once, even if a store supplied some before them.
- Every request's URL is now exactly the one every other FeatureHub SDK sends, so that they share the copies a CDN holds. Every `/` at the end of the FeatureHub URL is removed, not only one, and the snapshot client sends the context sorted by name, with a space as `%20`.
- `FeatureUpdater` keeps the query string of the FeatureHub URL, encodes the feature's key and sends the config's extra headers. It did none of these. Options given to one `updateKey` call no longer apply to later ones.
- With catch-and-release, listeners are told of a store's updates that are applied at once.
- The OpenFeature web provider emits `PROVIDER_CONFIGURATION_CHANGED` when a context's features arrive after the change timed out, and stays `STALE` after a context change once the connection has stopped for good.

**Rollout strategies**

- Dates that do not exist, such as `2020-02-30`, are not dates. They were taken for another day.
- An attribute of a type the SDK does not know does not match. Reading the feature used to throw.

**Redis store**

- With a read-only config, Redis's features always win over another store's.
- It refuses a config with several API keys, as they are different environments.
- `refreshTimeout` must be more than 0, and `retryUpdateCount: 0` means a single attempt. It used to stop the store loading and disconnecting.
- A read-only config needs an API key that names its environment, and takes only one.
- An invalid Redis URL no longer leaves an unusable store with a read-only config.
