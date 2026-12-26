---
"featurehub-javascript-core-sdk": minor
"featurehub-javascript-node-sdk": minor
"featurehub-store-redis": minor
"featurehub-openfeature-common": minor
"featurehub-openfeature-node-sdk": minor
---

Read-only mode (FeatureHub feature store specification 1.4.0): a process can get its features from Redis alone, with no connection to FeatureHub and without writing to Redis. Something else has to keep Redis up to date.

- `EdgeFeatureHubConfig.readOnly(apiKey)` creates the config, and a Redis store created with it only reads. The key must be client-evaluated.
- Redis is checked for changes every 5 seconds, or the store's `refreshTimeout`, whose default is otherwise still 300.
- If Redis is empty or out of reach, the store keeps trying. Features already loaded stay.
- The OpenFeature Node provider has a `readOnly` option, used with a `configFactory`.
- Catch-and-release no longer holds back a store's features before FeatureHub has answered.
