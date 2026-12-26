---
"featurehub-openfeature-common": minor
"featurehub-openfeature-node-sdk": minor
"featurehub-openfeature-web-sdk": minor
---

A server-evaluated key has exactly one active context in both OpenFeature providers, as the FeatureHub protocol requires:

- **Web** accepts server-evaluated keys, which it used to refuse. Changing the context fetches the features for it, and OpenFeature reports `RECONCILING` meanwhile. Until they arrive, reads return the previous context's values with the reason `STALE`, and after `waitForReadyMs` the default with `PROVIDER_NOT_READY`.
- **Node** makes resolutions for different contexts take turns, each waiting for its own features. A resolution for another context used to fail with `INVALID_CONTEXT` while one was in progress.
- **Node** no longer answers for one context with another's values. After a context change timed out, a resolution for the previous context was answered from the new one's features.
- Features that do not arrive within `waitForReadyMs`, or can no longer be fetched, are `PROVIDER_NOT_READY`. They were `GENERAL`.
