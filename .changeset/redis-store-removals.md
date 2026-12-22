---
"featurehub-store-redis": patch
---

The Redis store follows the FeatureHub feature store specification 1.1.0:

- Features deleted from FeatureHub are removed from Redis. A complete set of features that only left some out was not written, and a deletion could be lost if another process had written first, so deleted features stayed in Redis and were loaded by any process that started later. A feature another process has added since is kept.
- Redis operations run one at a time and in order. Updates arriving close together could overwrite each other.
- `close()` stops following the repository and disconnects from Redis, once the updates already received are written. It used to leave the connection open, which kept the process running. A closed store cannot be used again.
- Losing the connection to Redis no longer ends the process. The error is logged, the client reconnects, and an interrupted update is retried. If Redis comes back without the features, they are written again. `connected` is false meanwhile.
- `init()` attaches only once, however often it is called.
- It refuses to initialise without an API key: the Redis keys are named by its environment, so every config without one shared the same keys.
- The sha orders feature ids by code unit, not by locale, so that it is the same in every SDK.
