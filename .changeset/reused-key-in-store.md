---
"featurehub-javascript-core-sdk": patch
"featurehub-javascript-client-sdk": patch
"featurehub-javascript-node-sdk": patch
"featurehub-openfeature-node-sdk": patch
"featurehub-store-redis": patch
---

Follows FeatureHub protocol 1.28.15:

- A feature no longer loses its value when a store still has an out of date copy of another feature under the same key. This happened after one feature was renamed and another was given its old key.
- A renamed feature keeps its key when the store's copy of it is older and the store has another feature with that key.
- An application's own connection is asked once for a context, not twice, if that context is built again while its request is in flight, or by a listener that is told of the change.
- An application's own connection that brings all the features and then throws has answered: it is not asked again for the same context.
- With a client-evaluated key and a polling interval of 0, calling `init()` again, or initialising the OpenFeature provider again, makes one more request if none has succeeded. Nothing could ask again if only a store had brought features.
- The Redis store no longer writes the features of an application's own store to Redis. A source is a store if its name ends in `-store`; it knew only the names of the SDK's own stores.
- The OpenFeature server provider, with a server-evaluated key, gives a newer context a request and a full `waitForReadyMs` of its own when FeatureHub does not answer for the one before. It was not asked for, and its flags had their defaults. A flag read that has to wait for an earlier context first can now take longer than `waitForReadyMs`.
