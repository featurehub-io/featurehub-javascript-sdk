---
"featurehub-javascript-core-sdk": minor
"featurehub-javascript-client-sdk": patch
"featurehub-javascript-node-sdk": patch
---

Rollout strategies are evaluated as the FeatureHub rollout strategy specification 2.0.0 says, which the SDK's `sdk_version=2` now requires (FeatureHub protocol 1.4.0):

- **Semantic version** attributes are SemVer 2.0.0: they are ordered by SemVer precedence, so pre-releases are understood (`1.2.3-beta` is lower than `1.2.3`), and a missing minor or patch is `0` (`2.0` equals `2.0.0`). _Includes_ and _excludes_ now take [node-semver ranges](https://github.com/npm/node-semver#ranges) (`^1.2.0`, `~1.4`, `>=1.0.0 <2.0.0`, `1.x || >=3.0.0`), where they used to mean the same as _equals_ and _not equals_. _Not equals_ now matches only when the supplied version equals none of the values; it used to match if any value was different. A supplied value that is not a version never matches, and values that are not versions are ignored. `semver-compare` is replaced by `semver`.
- **Number** attributes: _includes_, _excludes_, _starts with_, _ends with_ and _regex_ never match. They used to compare the number written as a string, so `10` included `1`.
- **Lists** in the context: _not equals_ and _excludes_ match only when every supplied value matches, so a user whose roles are `admin` and `viewer` no longer matches _excludes_ `admin`. A supplied value that is not of the attribute's type is ignored, and an attribute with none left does not match.
- **Boolean** attributes accept only a boolean, or `true` / `false` in any case. Anything else used to be read as false.
- `false`, `0` and an empty string can be matched: they never were. Numbers and booleans in the context match string attributes.
- An invalid regular expression, or an address that is not IPv4, does not match. Each used to throw from the code reading the feature.
