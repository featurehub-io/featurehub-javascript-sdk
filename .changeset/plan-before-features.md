---
"featurehub-openfeature-common": patch
"featurehub-openfeature-node-sdk": patch
---

With a server-evaluated key, a flag read with a changed context (another plan, say) asks FeatureHub for that context's features even if none have arrived yet, and waits for them. If the first request had failed, it returned the default at once, and only the first context was ever asked for.
