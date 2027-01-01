---
"featurehub-javascript-core-sdk": minor
"featurehub-javascript-client-sdk": patch
"featurehub-javascript-node-sdk": patch
"featurehub-openfeature-common": patch
"featurehub-openfeature-web-sdk": patch
"featurehub-openfeature-node-sdk": patch
---

Follows FeatureHub protocol 1.28.8:

- A connection made after `closeEdge()` starts afresh if the old one had been rejected, or its environment was stale. `connectionFailed` and `environmentStale` are `false` again, readiness is `Ready` once its features arrive, and an OpenFeature provider that was `STALE` is `READY`. They stayed as they were for good, and with passive polling nothing was asked for again. If the new connection stops too, the listeners are told again.
- If a listener that is told of a stopped connection replaces it, the listeners after it are no longer told of the old one.
- A web provider whose context changed while its connection was stopped asks for that context's features once there is a new one.
- A FeatureHub URL whose host name has a `%` in it is refused as not valid. It was decoded, and logged. An IPv6 address, a user name, a password, a path and a query can still have one.
- An application's own edge service provider can return the same edge service each time. If that had a `replaced()`, it was told that it had been replaced by itself, so it could stop bringing features.
- An OpenFeature provider whose connection was rejected before it had any features is no longer fatal once that connection is replaced: it reports an ordinary error until the features arrive. With passive polling it stayed fatal for good if the new connection's first request failed.
- If a readiness listener replaces the connection again as it is told of the first replacement, the user's context uses the newest one.
- If a store has brought features since the connection was rejected, readiness is `Stale` once that connection is replaced, not `NotReady`, and an OpenFeature provider gives those features.
- A connection that a listener replaces while it is still being made is closed. It was left open beside the newer one.
- What such a connection still reports while it is being made is ignored. A failure, a stale environment or features from it changed the newer one's state.
- A connection that brings features and then can't be made leaves readiness `Stale`, not `Ready`.
- A listener told of features that catch-and-release holds back can release them there and then, and readiness stays `Ready` if the connection is replaced later.
- With a server-evaluated key, a listener told that the user's context is changing can change it again (from one plan to another, say). The older change is no longer asked for after the newer one, which could leave its features in use.
- A `data:` URL can have a `%` in it.
- With catch-and-release on, if that new connection is itself replaced before its features are released, readiness is `Stale` again: they are dropped, and those in use are from before the first one stopped.
