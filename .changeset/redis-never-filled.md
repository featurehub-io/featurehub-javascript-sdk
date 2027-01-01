---
"featurehub-store-redis": patch
---

If Redis was empty when the store started, and FeatureHub's complete set then could not be written, the next attempt to write it removed features another process had stored in the meantime. They are now kept, whether FeatureHub's set came while the store was connecting or after. A refresh writes a set that came after only while Redis still has no features, and otherwise loads what is there.

If FeatureHub sent one feature again at the same version (locked, say) while the store was connecting, the older copy was written. The newest one is now.

A feature that FeatureHub deletes by its key no longer comes back if only a write that failed had seen it in Redis.
