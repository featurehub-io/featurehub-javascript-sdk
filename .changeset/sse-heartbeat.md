---
"featurehub-javascript-core-sdk": patch
"featurehub-javascript-client-sdk": patch
"featurehub-javascript-node-sdk": patch
---

Streaming ignores FeatureHub Edge's optional SSE heartbeat (FeatureHub protocol 1.3.1). It is an `ack` event whose data is a JSON string, not an object. Every `ack` is now ignored without decoding its data, so no data can cause an error, and the last event id is left as it was. A heartbeat still shows the connection is working, so it resets the reconnection failure count, and Node's read timeout as before.
