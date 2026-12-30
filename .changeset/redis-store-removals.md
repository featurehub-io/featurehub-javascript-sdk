---
"featurehub-store-redis": patch
---

The Redis store follows the FeatureHub feature store specification 1.3.0:

- Features deleted from FeatureHub are removed from Redis. A complete set of features that only left some out was not written, and a deletion could be lost if another process had written first, so deleted features stayed in Redis and were loaded by any process that started later. A feature another process has added since is kept.
- Redis operations run one at a time and in order. Updates arriving close together could overwrite each other.
- `close()` stops following the repository and disconnects from Redis, once the updates already received are written. It used to leave the connection open, which kept the process running. A closed store cannot be used again.
- Losing the connection to Redis no longer ends the process. The error is logged, the client reconnects, and an interrupted update is retried. A refresh, including the one on reconnecting, only reads: if Redis comes back without the features, FeatureHub's next update writes them. `connected` is false meanwhile.
- A store that cannot connect when it is constructed logs the error. It used to be an unhandled rejection, which ends the process.
- The store follows FeatureHub from the start, not only once Redis has connected. If FeatureHub answered first, its complete set was never written, and the next update wrote a single feature, which any process that started later took for the complete set. A single feature is no longer written to an empty Redis without the rest, and the older features in Redis no longer replace newer ones from FeatureHub.
- A newer feature another process wrote reaches this process at the next refresh even if this one has written to Redis since. It was taken as already seen, so a process without a FeatureHub connection kept the old value.
- A feature deleted from FeatureHub no longer comes back if the deletion could not be written to Redis. The next update that is written removes it.
- Features from another store, such as a local YAML file, are not written to Redis.
- `init()` attaches only once, however often it is called.
- It refuses to initialise without an API key: the Redis keys are named by its environment, so every config without one shared the same keys.
- The sha orders feature ids by code unit, not by locale, so that it is the same in every SDK.
