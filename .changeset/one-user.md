---
"featurehub-javascript-core-sdk": minor
"featurehub-javascript-client-sdk": minor
"featurehub-javascript-node-sdk": minor
"featurehub-react-sdk": minor
"featurehub-solid-sdk": minor
"featurehub-openfeature-common": minor
"featurehub-openfeature-node-sdk": minor
"featurehub-openfeature-web-sdk": minor
---

A server-evaluated key is for one user, and the SDK now enforces it (FeatureHub protocol 1.16.0). Another user, signing in and signing out included, needs a new config or provider. Client-evaluated keys are not affected.

- `build()` with another user key is rejected with `UserChangedError`. Nothing is requested, and the context goes back to what it was. **If your application changes the user of a server-evaluated config, close it and create a new one instead.**
- The OpenFeature providers refuse a context with another `targetingKey` with `INVALID_CONTEXT`. The web provider is in `ERROR` until the user's own context is set again, and the Node provider refuses only that evaluation. Set the context before the web provider, and give the `targetingKey` in every Node evaluation.
- The React and Solid `FeatureHub` components create a new config when `userKey` changes, and wait for its features. With a config you share through `FeatureHub.set`, they leave its user alone unless `userKey` is given.
- `EdgeFeatureHubConfig.config()` returns a new config once the last one is closed.
- The OpenFeature web provider no longer becomes `READY` when the context set while it was initialising is one it cannot use.
