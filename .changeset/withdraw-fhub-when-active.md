---
"featurehub-javascript-core-sdk": patch
"featurehub-javascript-node-sdk": patch
"featurehub-openfeature-common": patch
"featurehub-openfeature-node-sdk": patch
"featurehub-openfeature-web-sdk": patch
---

`fhubWhenActive` is withdrawn, as FeatureHub will not go in this direction and never sent it. A strategy attribute of that name is matched against the context like any other, and a context key named `fhubWhenActive` is sent to FeatureHub, and passed through by the OpenFeature providers, like any other key. The feature snapshot store's ETag no longer has a clock part (`_t<count>`): it is the snapshot's `sha` in quotes, and `clockBoundaries` always returns an empty list. It and the other arguments of `snapshotEtag` are deprecated (feature snapshot protocol 2.1.0). The handler no longer reads the store's clock for each request; `now` can still be passed to evaluate at a fixed time.
