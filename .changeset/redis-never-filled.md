---
"featurehub-store-redis": patch
---

If Redis was empty when the store started, and FeatureHub's complete set then could not be written, the next attempt to write it removed features another process had stored in the meantime. They are now kept, whether FeatureHub's set came while the store was connecting or after. A refresh writes a set that came after only while Redis still has no features, and otherwise loads what is there.
