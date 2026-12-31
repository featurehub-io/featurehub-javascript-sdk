---
"featurehub-openfeature-web-sdk": patch
"featurehub-javascript-core-sdk": patch
"featurehub-javascript-client-sdk": patch
"featurehub-javascript-node-sdk": patch
---

With a server-evaluated key and an application's own edge service, building the same context again no longer calls `contextChange` once that context's features have arrived. It is still called again if it failed, or if only a store, or a connection that has since been replaced, has brought features. The OpenFeature web provider asks again after a replacement too.
