---
"featurehub-store-redis": patch
---

If Redis was empty when the store started, and FeatureHub's complete set then could not be written, the next refresh that wrote it removed features another process had stored in the meantime. It now writes the set only while Redis still has no features, and otherwise loads what is there.
