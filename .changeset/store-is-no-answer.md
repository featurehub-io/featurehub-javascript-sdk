---
"featurehub-openfeature-common": patch
"featurehub-openfeature-web-sdk": patch
---

If a store had brought features and FeatureHub's first request failed, giving the web provider the same context again never asked FeatureHub, so with a polling interval of 0 its features never came. It asks now, and the store's features are used meanwhile.
