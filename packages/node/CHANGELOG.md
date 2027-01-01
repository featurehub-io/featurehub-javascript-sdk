## 2.2.0

### Minor Changes

- f54760a: Follows FeatureHub protocol 1.28.5, feature store 1.13.2, rollout strategies 2.1.5 and feature snapshot protocol 2.5.1:

  **One context's values are no longer given to another**
  - `LocalSessionStore` keeps the features of each context apart when the API key is server-evaluated.
  - `build()` for a context whose features are still being fetched waits for them, where it used to return at once. If fetching them failed, calling it again fetches them again.
  - With a server-evaluated key and streaming, awaiting `build()` waits for the context's features. It returned before they arrived, so the next read had no value, or the one from before the change.
  - With a server-evaluated key, `build()` waits for up to 10 seconds (`ServerEvalFeatureContext.featuresTimeoutMs`), whether polling or streaming. With active polling it waited for as long as FeatureHub returned errors, even after the config was closed.
  - A `build()` overtaken by another change to the context waits for the newest change's features. It finished before they arrived, or never.
  - With catch-and-release, changing the context discards the updates held for the previous one.
  - `FeatureSnapshotStore` refuses to attach to a snapshot server that is sent the context.
  - With a server-evaluated key, an OpenFeature provider that is closed and initialised again is still for the same user. Another user's context is refused with `INVALID_CONTEXT`, where it used to be accepted: **if your application initialises one provider object again for another user, create a new provider instead.** In Node, a provider that has had a user must be given their `targetingKey` when it is initialised again, in OpenFeature's global context for example.
  - With a server-evaluated key, an OpenFeature provider whose `configFactory` returns a config that already has its user is for that user. In Node, a failed `initialize` could leave it accepting a second user, who could be given the first one's values. Initialised with no `targetingKey`, the Node provider uses the context the config was built with (an anonymous user's new attributes replace it), and it no longer takes the features held for that context to be those of another plan.
  - Initialising a Node provider that is already running does nothing, where it used to close its connection and make another. With a server-evaluated key, another user's context is refused.
  - After a first context that it could not use and then another, the web provider starts with the next valid one. It stayed in `ERROR`.
  - An OpenFeature provider that is initialised again without being closed, after its first try failed, closes the connection it had and uses the new one. With a server-evaluated key it never became ready.
  - With a server-evaluated key, `build()` for another user is rejected with `UserChangedError` once the config is closed too. It returned as if it had worked.
  - When the context changes quickly, streaming and polling no longer send one context's header with another's `contextSha`. A CDN could then have kept one user's features under another's address.
  - Whatever a request or stream for a previous context is answered with is ignored. A 4xx stopped the SDK for good, though the current context's request was accepted.
  - The first features to arrive for a new context replace the previous one's whatever their versions. An older version was rejected, which left the previous context's value.
  - While a new context's features are awaited, a single update or delete no longer changes the previous context's, which are still being served, and a stream lost before they arrive starts afresh rather than after that update.
  - `InternalFeatureRepository.receiverForContext` lets your own edge service say which context its features are for. See "Supplying your own edge service" in the README.

  **Features**
  - A feature that is renamed in FeatureHub moves to its new key, and the old key has no value. A single update left the value under both, and a late one from before the rename could bring the old key back. The snapshot store and the OpenFeature providers follow it too, and `PROVIDER_CONFIGURATION_CHANGED` has both keys.
  - A store's copy from before a rename or a change of type no longer undoes it.
  - With catch-and-release, a change without a new version (of a lock, a key or a rollout strategy) is released. It was lost.
  - A feature whose version is not a number is ignored, as one without a version is. It was applied, and stored in Redis.
  - Listeners are called once every feature of an update is in place, so they never read half of it.
  - `waitForReady` returns as soon as the features arrive, and on time when they do not. It could take 200 ms longer.
  - The snapshot client never sends an application's own `If-None-Match`. A 304 to its first request left it with no features.
  - The OpenFeature web provider reports `ERROR` for a context FeatureHub cannot represent, until it is given a valid one. The end of an earlier change could report it as ready, and an invalid context to start with left it unusable. With a client-evaluated key only the resolutions are errors.
  - Repeating a context change in the OpenFeature web provider waits only for what is left of the first wait.
  - The local storage store ignores a late update that is older than what it holds, and does not store a lone update as if it were every feature.
  - Features that arrive just as the context changes are stored for the context they were evaluated for. If a feature listener changed the context, they were also taken for the new context's, so `build()` did not wait.
  - Only the scheme, host and port of a URL are logged, never its path, its query, a user and password, or the API key, at every level and in the errors of failed requests. A query can hold the user's context. Nor is an answer that cannot be read, and of the features received only their keys and versions are. The error for a Redis URL that is not valid does not have its password, and of an error Redis answers with, which can repeat it, only the code is logged (`ERR`, say). The text that comes with an HTTP status is not logged either, nor in `PollingError`'s message. The error for a FeatureHub URL that is not valid is an `InvalidConfigurationError` without the URL: it had the API key. Nothing is logged of a FeatureHub URL that is not valid, or has no `http://` or `https://`, as its password can be anywhere in it. Error reporters that record the local variables of the functions an error passes through no longer get the URL or the API key from a failed request.
  - A YAML store created once FeatureHub's features have arrived is ignored. It removed every feature that is not in its file. With a read-only config it is ignored once the shared store's features have been read.
  - `waitForReady` returns when the config is closed. It waited for its whole time.
  - With passive polling, the OpenFeature providers ask FeatureHub again while they wait for features, at most once an interval. With an interval of 0, a Node resolution whose context's only request has failed no longer waits: it is `PROVIDER_NOT_READY` at once, and `initialize` fails at once if its only request does. A context change in the web provider ends then too, and setting the context again makes a new request.
  - In the web provider, a flag read in the same millisecond that a context change timed out no longer has the earlier context's value.
  - With a server-evaluated key, the OpenFeature providers' first request has the user's context. They made one without it first, and waited for its answer, or opened a stream only to close it.
  - After `closeEdge()`, once a new connection has been made, whatever the old one is still answered with is ignored. Its features could replace the new one's, and a rejection stopped the new one for good. Updates from the old one that catch-and-release still held back are dropped too, as the new one brings every feature again. A custom edge service can be told with the optional `replaced()`.
  - With a server-evaluated key, `newContext().build()` after `closeEdge()` makes a new connection, in the mode the config now has. It kept asking the closed one, so nothing arrived again. Contexts and OpenFeature providers made before that carry on with the new connection, and client-evaluated contexts do too.
  - Reading a flag with `config.feature()` no longer counts as another user of the context, which `config.close()` would have waited for.
  - `build()` returns at once if its stream is closed. It waited for 10 seconds.
  - The Node SDK can be loaded with an invalid `FEATUREHUB_CONNECT_TYPE` or `FEATUREHUB_CONNECT_INTERVAL`, which a read-only config does not use. Creating any other config with one is an error.
  - An OpenFeature provider that is closed and initialised again is no longer told `PROVIDER_STALE` for the connection it had before.
  - A feature deleted and made again with the same key replaces the old one. It kept its old value until its version passed the old feature's.
  - After a streaming event that cannot be read, Node reconnects without a `Last-Event-ID`, so that the lost change arrives.
  - The snapshot client is ready again after going back to a context when another's request failed, and after building the first context when its URL is the one already fetched.
  - A config with no Edge URL and no API key, such as one with a YAML store for local development, gives each `newContext()` a context of its own, and evaluates the features here, for any number of users. They all shared one, whose strategies were not evaluated.
  - A late delete of a feature no longer removes another made since with the same key, and a delete discards an update held back by catch-and-release for the feature.
  - With passive polling, a refresh that fails after features have arrived is logged. The rejection was unhandled, which ended a Node process. Once FeatureHub has rejected the API key, reading a feature asks for nothing more.
  - With passive polling, reading a feature that is not held asks FeatureHub for features, at most once an interval, in the OpenFeature providers too. After a failed first request nothing asked again, so every feature stayed without a value.
  - `FeatureSnapshotStore` follows a change of only a feature's lock.
  - The OpenFeature providers emit `PROVIDER_CONFIGURATION_CHANGED` when a feature's value or lock changes without a new version, as a date rule does with a server-evaluated key.
  - Building a context after its config is closed no longer connects to FeatureHub again.
  - With catch-and-release, FeatureHub's first features are applied at once, even if a store supplied some before them.
  - Every request's URL is now exactly the one every other FeatureHub SDK sends, so that they share the copies a CDN holds. Every `/` at the end of the FeatureHub URL is removed, not only one, and the snapshot client sends the context sorted by name, with a space as `%20`.
  - `FeatureUpdater` keeps the query string of the FeatureHub URL, encodes the feature's key and sends the config's extra headers. It did none of these. Options given to one `updateKey` call no longer apply to later ones.
  - With catch-and-release, listeners are told of a store's updates that are applied at once.
  - The OpenFeature web provider emits `PROVIDER_CONFIGURATION_CHANGED` when a context's features arrive after the change timed out, and stays `STALE` after a context change once the connection has stopped for good.

  **Rollout strategies**
  - Dates that do not exist, such as `2020-02-30`, are not dates. They were taken for another day.
  - An attribute of a type the SDK does not know does not match. Reading the feature used to throw.

  **Redis store**
  - A refresh no longer undoes a rename or a change of type that FeatureHub has sent.
  - Stored features of which none is valid, such as `[{}]`, are ignored, rather than removing every feature. This goes for the local storage store too.
  - With a cluster, a deletion that was interrupted corrects the stored sha when it is retried, so that other processes see it, and closing the store while the connection is down disconnects within 5 seconds. It never did.
  - A feature that could not be written, but that another process stored, is removed once FeatureHub has deleted it. It came back at the next refresh.
  - An out-of-date full set no longer leaves Redis with an older version of a feature than the application has, after a newer one could not be written, or came before the first full set.
  - If Redis is emptied, the store writes back what it last held, not features that another process had since deleted.
  - If Redis cannot be read when the store starts, the first read that succeeds writes what FeatureHub has sent, and removes the features it no longer has. An empty Redis stayed empty until FeatureHub's next update. If that write fails, each refresh tries it again; the application was given Redis's older features instead.
  - With a read-only config, Redis's features always win over another store's.
  - It refuses a config with several API keys, as they are different environments.
  - `refreshTimeout` must be more than 0, and `retryUpdateCount: 0` means a single attempt. It used to stop the store loading and disconnecting.
  - A read-only config needs an API key that names its environment, and takes only one.
  - An invalid Redis URL no longer leaves an unusable store with a read-only config.

- 3918ae0: A server-evaluated key is for one user, and the SDK now enforces it (FeatureHub protocol 1.16.0). Another user, signing in and signing out included, needs a new config or provider. Client-evaluated keys are not affected.
  - `build()` with another user key is rejected with `UserChangedError`. Nothing is requested, and the context goes back to what it was. **If your application changes the user of a server-evaluated config, close it and create a new one instead.**
  - The OpenFeature providers refuse a context with another `targetingKey` with `INVALID_CONTEXT`. The web provider is in `ERROR` until the user's own context is set again, and the Node provider refuses only that evaluation. Set the context before the web provider, and give the `targetingKey` in every Node evaluation.
  - The React and Solid `FeatureHub` components create a new config when `userKey` changes, and wait for its features. With a config you share through `FeatureHub.set`, they leave its user alone unless `userKey` is given.
  - `EdgeFeatureHubConfig.config()` returns a new config once the last one is closed.
  - The OpenFeature web provider no longer becomes `READY` when the context set while it was initialising is one it cannot use.

- 38e6af0: Read-only mode (FeatureHub feature store specification 1.4.0): a process can get its features from Redis alone, with no connection to FeatureHub and without writing to Redis. Something else has to keep Redis up to date.
  - `EdgeFeatureHubConfig.readOnly(apiKey)` creates the config, and a Redis store created with it only reads. The key must be client-evaluated.
  - Redis is checked for changes every 5 seconds, or the store's `refreshTimeout`, whose default is otherwise still 300.
  - If Redis is empty or out of reach, the store keeps trying. Features already loaded stay.
  - The OpenFeature Node provider has a `readOnly` option, used with a `configFactory`.
  - Catch-and-release no longer holds back a store's features before FeatureHub has answered.

### Patch Changes

- 68e9fa8: With a server-evaluated key and an application's own edge service, building the same context again no longer calls `contextChange` once that context's features have arrived. It is still called again if it failed, or if only a store, or a connection that has since been replaced, has brought features. The OpenFeature web provider asks again after a replacement too.
- 7e39c55: Follows FeatureHub protocol 1.28.8:
  - A connection made after `closeEdge()` starts afresh if the old one had been rejected, or its environment was stale. `connectionFailed` and `environmentStale` are `false` again, readiness is `Ready` once its features arrive, and an OpenFeature provider that was `STALE` is `READY`. They stayed as they were for good, and with passive polling nothing was asked for again. If the new connection stops too, the listeners are told again.
  - If a listener that is told of a stopped connection replaces it, the listeners after it are no longer told of the old one.
  - A web provider whose context changed while its connection was stopped asks for that context's features once there is a new one.
  - A FeatureHub URL whose host name has a `%` in it is refused as not valid. It was decoded, and logged. An IPv6 address, a user name, a password, a path and a query can still have one.
  - An application's own edge service provider can return the same edge service each time. If that had a `replaced()`, it was told that it had been replaced by itself, so it could stop bringing features.
  - An OpenFeature provider whose connection was rejected before it had any features is no longer fatal once that connection is replaced: it reports an ordinary error until the features arrive. With passive polling it stayed fatal for good if the new connection's first request failed.
  - If a readiness listener replaces the connection again as it is told of the first replacement, the user's context uses the newest one.
  - If a store has brought features since the connection was rejected, readiness is `Stale` once that connection is replaced, not `NotReady`, and an OpenFeature provider gives those features.
  - A connection that a listener replaces while it is still being made is closed. It was left open beside the newer one.
  - What such a connection still reports while it is being made is ignored. A failure, a stale environment or features from it changed the newer one's state.
  - A connection that brings features and then can't be made leaves readiness `Stale`, not `Ready`.
  - A listener told of features that catch-and-release holds back can release them there and then, and readiness stays `Ready` if the connection is replaced later.
  - With a server-evaluated key, a listener told that the user's context is changing can change it again (from one plan to another, say). The older change is no longer asked for after the newer one, which could leave its features in use.
  - A `data:` URL can have a `%` in it.
  - With catch-and-release on, if that new connection is itself replaced before its features are released, readiness is `Stale` again: they are dropped, and those in use are from before the first one stopped.

- dc469cf: Follows FeatureHub protocol 1.28.16:
  - A feature no longer loses its value when a store still has an out of date copy of another feature under the same key. This happened after one feature was renamed and another was given its old key.
  - A renamed feature also keeps its value when a store has two or more other features under its key.
  - A renamed feature keeps its key when the store's copy of it is older and the store has another feature with that key.
  - An application's own connection is asked once for a context, not twice, if that context is built again while its request is in flight, or by a listener that is told of the change.
  - An application's own connection that brings all the features and then throws has answered: it is not asked again for the same context.
  - With a client-evaluated key and a polling interval of 0, calling `init()` again, or initialising the OpenFeature provider again, makes one more request if none has succeeded. Nothing could ask again if only a store had brought features.
  - When a store, or a connection of the application's own, changes the user's plan (say) as it is told of a change or is closed for one, FeatureHub is asked for the newest plan last. The older one was asked for after it, and its features were used.
  - The Redis store no longer writes the features of an application's own store to Redis. A source is a store if its name ends in `-store`; it knew only the names of the SDK's own stores.
  - The OpenFeature server provider, with a server-evaluated key, gives a newer context a request and a full `waitForReadyMs` of its own when FeatureHub does not answer for the one before. It was not asked for, and its flags had their defaults. A flag read that has to wait for an earlier context first can now take longer than `waitForReadyMs`.
  - When the user's plan (say) is changed, and a listener that is told of it changes it back at once, its features are asked for again. With polling, and with a server of the application's own, nothing was asked for, and readiness stayed `Stale`.
  - Closing a config closes everything the application gave it (interceptors, stores, usage plugins and connections), once each, though one of them fails or closes the config again itself. The failure is logged. What came after it was left open, and a store that failed to close could end a Node process.
  - With polling, a request for the user's previous plan (say) that is never answered no longer holds up the one for the new plan: it is cancelled. A poll's timeout now covers the whole answer, as one that stopped part way ended polling for good.

- 65ce2a4: Rollout strategies are evaluated as the FeatureHub rollout strategy specification 2.0.0 says, which the SDK's `sdk_version=2` now requires (FeatureHub protocol 1.4.0):
  - **Semantic version** attributes are SemVer 2.0.0: they are ordered by SemVer precedence, so pre-releases are understood (`1.2.3-beta` is lower than `1.2.3`), and a missing minor or patch is `0` (`2.0` equals `2.0.0`). _Includes_ and _excludes_ now take [node-semver ranges](https://github.com/npm/node-semver#ranges) (`^1.2.0`, `~1.4`, `>=1.0.0 <2.0.0`, `1.x || >=3.0.0`), where they used to mean the same as _equals_ and _not equals_. _Not equals_ now matches only when the supplied version equals none of the values; it used to match if any value was different. A supplied value that is not a version never matches, and values that are not versions are ignored. `semver-compare` is replaced by `semver`.
  - **Number** attributes: _includes_, _excludes_, _starts with_, _ends with_ and _regex_ never match. They used to compare the number written as a string, so `10` included `1`.
  - **Lists** in the context: _not equals_ and _excludes_ match only when every supplied value matches, so a user whose roles are `admin` and `viewer` no longer matches _excludes_ `admin`. A supplied value that is not of the attribute's type is ignored, and an attribute with none left does not match.
  - **Boolean** attributes accept only a boolean, or `true` / `false` in any case. Anything else used to be read as false.
  - `false`, `0` and an empty string can be matched: they never were. Numbers and booleans in the context match string attributes.
  - An invalid regular expression, or an address that is not IPv4, does not match. Each used to throw from the code reading the feature.

- 2a1302b: Streaming ignores FeatureHub Edge's optional SSE heartbeat (FeatureHub protocol 1.3.1). It is an `ack` event whose data is a JSON string, not an object. Every `ack` is now ignored without decoding its data, so no data can cause an error, and the last event id is left as it was. A heartbeat still shows the connection is working, so it resets the reconnection failure count, and Node's read timeout as before.
- 65ce2a4: `fhubWhenActive` is withdrawn, as FeatureHub will not go in this direction and never sent it. A strategy attribute of that name is matched against the context like any other, and a context key named `fhubWhenActive` is sent to FeatureHub, and passed through by the OpenFeature providers, like any other key. The feature snapshot store's ETag no longer has a clock part (`_t<count>`): it is the snapshot's `sha` in quotes, and `clockBoundaries` always returns an empty list. It and the other arguments of `snapshotEtag` are deprecated (feature snapshot protocol 2.1.0). The handler no longer reads the store's clock for each request; `now` can still be passed to evaluate at a fixed time.
- Updated dependencies [68e9fa8]
- Updated dependencies [f54760a]
- Updated dependencies [3918ae0]
- Updated dependencies [38e6af0]
- Updated dependencies [7e39c55]
- Updated dependencies [dc469cf]
- Updated dependencies [65ce2a4]
- Updated dependencies [2a1302b]
- Updated dependencies [65ce2a4]
  - featurehub-javascript-core-sdk@2.2.0

## 2.1.0

### Minor Changes

- 78e9f71: Configuration follows the FeatureHub protocol:
  - **Poll intervals** must be `0` (poll once) or at least 5 seconds; `restActive()` and `restPassive()` throw an `InvalidConfigurationError` otherwise. `restActive(0)` and `restPassive(0)` now poll once, where they were silently ignored.
  - **Node environment variables:** `FEATUREHUB_CONNECT_TYPE` (`active`, `passive` or `streaming`) and `FEATUREHUB_CONNECT_INTERVAL` (such as `30s`) choose the default connection mode. The legacy `FEATUREHUB_POLLING_INTERVAL` and `FEATUREHUB_POLLING_PASSIVE` are read as before, only when neither new variable is set, and log a deprecation warning.
  - **A host URL with a query string** keeps its parameters, ahead of the SDK's own; it used to produce a broken URL. `featureUrl()` now returns a working URL.
  - **`modifyRequestFunction`** can no longer replace the SDK's `x-featurehub` header, and headers it sets on a replaced headers object are now sent.

- 78e9f71: The Node SDK reads the rest of the FeatureHub environment variables, each only when your code does not set the same thing:
  - `FEATUREHUB_EDGE_URL`, and `FEATUREHUB_CLIENT_API_KEY` (or else `FEATUREHUB_SERVER_API_KEY`), for an `EdgeFeatureHubConfig` given no URL or API key
  - `FEATUREHUB_POLLING_REQ_TIMEOUT`: how long a polling request may take
  - `FEATUREHUB_SSE_CONNECT_TIMEOUT` and `FEATUREHUB_SSE_READ_TIMEOUT`: how long opening a stream may take, and how long an open stream may go without data, before it is reconnected (a read timeout of 5 minutes or less logs a warning, as Edge may be silent that long)
  - `FEATUREHUB_SSE_INITIAL_RETRY_DELAY`, `FEATUREHUB_SSE_MAX_RETRY_DELAY` and `FEATUREHUB_SSE_BACKOFF_MULTIPLIER`: the reconnection backoff

  An invalid value is ignored with a warning, and the default applies.

- 78e9f71: The SDK now speaks generation 2 of the FeatureHub protocol: every poll and streaming connection sends `sdk_version=2`, which tells Edge it can skip resending features the SDK already has.
  - **Last-Event-ID:** streaming keeps the id of the last event it received and sends it when it reconnects, so Edge can hold a quiet connection open without resending features. A browser's `EventSource` does this itself; in Node the SDK now makes every reconnection itself, sending it. A context change never sends the old context's id.
  - **Quiet connections and clean byes:** a connection that lasts and ends with Edge's `bye` is a clean end, not a failure, however many come in a row.
  - **Short connections:** a connection that ends within 10 seconds of its request (a CDN or cache replaying a closed stream) counts as a failure even if it ended with a `bye`, and a warning is logged after three in a row.
  - **Backoff:** Node backs off between failed connections (`FeatureHubEventSourceClient.reconnectPolicy`), and `reconnectPolicy.maxAttempts` optionally stops streaming for good after that many reconnection attempts.

- 78e9f71: The feature snapshot client (feature snapshot protocol 2.0.0): `featureSnapshotConfig({ url })` gives a config whose features come from your own server, a snapshot server, instead of FeatureHub Edge. It polls actively or passively, sends the context as query parameters (or, with `sendContext: false`, evaluates locally), and sends back the server's ETag for that context. A `4xx` other than `429` stops it for good. `decodeFeatureSnapshot` reads a snapshot. The client computes no SHA.

  Also:
  - `EdgeService.contextChange` is given the context's attributes as well as its header
  - a repository's `apply` takes an optional time to evaluate at, used for `fhubWhenActive` and for the current time a `DATE` or `DATETIME` attribute uses when the context does not supply it
  - `parseUtcDateTime` is exported

- 78e9f71: The feature snapshot server (feature snapshot protocol 2.0.0): `FeatureSnapshotStore` follows a config's repository and serves its features, evaluated for each request's context, and `featureSnapshotHandler(store)` serves them over HTTP with ETags and `304`s. An ETag covers the features, the form (evaluated, or with strategies) and the context. It also changes as the clock passes a feature's `fhubWhenActive` or date times. A request with no context is evaluated as for an empty context unless the server chooses to serve strategies (`serveStrategiesWithoutContext`, or `includeStrategies`). The store refuses a server-evaluated API key.

### Patch Changes

- 78e9f71: Build the `x-featurehub` header and `contextSha` exactly as the FeatureHub protocol specifies, so every SDK sends the same values for the same context:
  - attribute keys are now URL-encoded as well as values, and attributes with no value are left out instead of being sent as `key=`
  - `contextSha` is the SHA-256 of the header as 64 lowercase hex characters (it was base64url), or `0` when there is no header
  - streaming connections now send `contextSha` too, and the browser's `xfeaturehub` query parameter is encoded with `encodeURIComponent`
  - polling clears its ETag when the context changes, and no longer keeps the ETag of a response whose context changed while it was in flight, or whose body could not be decoded

  Edge does not read `contextSha`, so feature evaluation is unchanged; a CDN in front of Edge will see each context's cache key change once.

- 78e9f71: The config and repository now say when the connection stops for good. `connectionFailed` and `environmentStale` are available on `FeatureHubConfig` and `FeatureHubRepository`, and `addConnectionEventListener` tells a `ConnectionEvent` (`ConnectionFailed` or `EnvironmentStale`) once, as an event of its own. Readiness alone cannot always say it: during a server-evaluated context change readiness is already `Stale`, so a failure then changes nothing a readiness listener sees. A listener added after the event is told at once.
- 78e9f71: Context attributes can now be date-times: `context.attributeValue("signedUp", new Date(...))`, or a list of them. They are sent to FeatureHub Edge as UTC ISO-8601 to the second (`2026-11-17T02:47:28Z`; any fraction of a second is dropped), evaluated locally by DATE and DATETIME strategies as dates (and by every other kind of strategy, and the percentage key, as their ISO-8601 string), and recorded in usage events as the same ISO-8601 strings. DATETIME strategy values are compared to the second as well. An invalid `Date` is left out rather than causing an error.
- 78e9f71: DATE and DATETIME strategies, and `fhubWhenActive`, now read date-time strings strictly as ISO-8601 and always as UTC: a date-time without an offset (`2021-05-05T10:00:00`) is UTC, rather than the machine's local time, so it matches the same way in every time zone and as FeatureHub Edge does. A string that is not ISO-8601 (`2020-06-15 10:00:00Z`, `15/06/2020`) is not a date-time and never matches.
- 78e9f71: The models are regenerated from the FeatureHub Edge API 1.2.0. `FeatureState.version` and `type` are now required, and `l` may be `null`; `FeatureEnvironmentCollection` has `pollInterval`; `StrategyAttributeWellKnownNames` gains `FhubWhenActive`; and a strategy attribute's `conditional`, `fieldName` and `type` are required. `BaseRolloutStrategyAttribute`, which the API no longer defines, is removed: use `RolloutStrategyAttribute`.
- 78e9f71: `FeatureStateHolder.getValue()` now says whether the value came from a percentage rollout matched locally (`EvaluatedFeature.split`, and `Applied.split` from strategy evaluation), so an OpenFeature provider can report `SPLIT` rather than `TARGETING_MATCH`. For a feature with no strategies, its `strategyId` is now the strategy the server applied (`v`, for a server-evaluated key); before, it was always undefined. Usage events carry that strategy id too.
- 78e9f71: Extra headers for FeatureHub Edge, for an API gateway, a proxy, extra authentication or tracing: `fhConfig.headers({...})`, or a function called for each request so a value such as a short-lived token stays current. They are sent with every poll and every streaming connection and reconnection. The SDK's own protocol headers (`x-featurehub`, `If-None-Match`, `Last-Event-ID`) always win over a header of the same name, in any case. A browser's `EventSource` cannot send headers, so in a browser they are only sent when polling, and a warning is logged if they are configured for streaming. The React and Solid `FeatureHub` components take a `headers` prop.
- 78e9f71: Add `FeatureStateHolder.getValue()`, which returns the evaluated feature (value plus the id of the rollout strategy that matched, if any) in one call. It is the public equivalent of the internal evaluation the typed getters already perform, so adapters such as the OpenFeature providers can report `variant`/`TARGETING_MATCH` without reaching into internals.

  `forceClose()` is now part of the `FeatureHubConfig` interface, allowing the owner of a config (for example an OpenFeature provider's `onClose`) to tear down the edge connection, repository and usage plugin immediately rather than relying on the reference-counted `close()`.

  The node and client SDK patches republish them after this core release so their published `featurehub-javascript-core-sdk` dependency is rewritten to `^2.1.0` (pnpm replaces `workspace:^` at publish time). This guarantees consumers of the OpenFeature providers get a core version that actually exposes `getValue()` and `forceClose()`, even with an existing lockfile.

- 78e9f71: Strategies can now use `fhubWhenActive`, an attribute FeatureHub sets to a UTC date-time: the strategy applies when the clock of the machine the SDK runs on compares with it as the attribute's conditional says, so a feature can switch on at a given moment (`GREATER_EQUALS`) or off at one (`LESS`). `EQUALS`, `NOT_EQUALS`, `GREATER`, `GREATER_EQUALS`, `LESS` and `LESS_EQUALS` are supported; any other conditional never matches, and the attribute's type is ignored. The comparison is to the whole second: the clock and the time are both truncated, so `EQUALS` matches for the whole of that second. It combines with the strategy's other attributes and percentages, is worked out on every evaluation, and is never taken from the context: a context attribute named `fhubWhenActive` is not sent to Edge. It is compared with the machine's clock in whole seconds since the epoch.
- 8188272: A host whose query string has a parameter name that is not valid percent-encoding (`?token%=abc`) no longer makes the config's constructor throw a `URIError`: the parameter is kept as written.
- 78e9f71: `FEATUREHUB_POLLING_INTERVAL` with a unit is now read as that duration: `5s` is 5 seconds. It was read with `parseInt`, so `5s` became 5 milliseconds. A bare number is still milliseconds, as before, and a value that is neither is an error naming the variable.
- 78e9f71: A feature whose lock (`l`) is absent or null is now unlocked: `locked` and `isLocked()` return `false` rather than `null`. A full set no longer calls the listeners of a feature that never existed, while a feature appearing or being deleted still calls them.
- 78e9f71: - A rollout strategy whose `percentage` is `null` now matches on its attributes; it never matched. A strategy whose `attributes` are `null` is now a plain percentage strategy; evaluating it threw an error. `null` now means the same as an absent field, as the protocol requires.
  - A context change on a polling connection that has been closed now makes one request, so the new context's features arrive, without starting polling again. It makes none once the connection has failed or the environment is stale.
- 78e9f71: Polling now takes its interval override from the `pollInterval` FeatureHub sends with each environment, in whole seconds, rather than from the `Cache-Control` header, which FeatureHub never meant as a polling signal and which is no longer read. The smallest `pollInterval` of at least 5 seconds replaces the configured interval, shorter or longer; values below 5 are ignored; a response without one returns to the configured interval; and an interval of `0` (poll once) never starts polling. `PollingBase.parseCacheControl` is removed, replaced by `applyPollInterval`.
- 8188272: A context change made while a poll is in flight no longer waits for ever when the request for the new context fails with a network error or a 5xx: its `build()` is told of the failure, and polling carries on.
- 78e9f71: Polling and streaming fixes, following the FeatureHub protocol:
  - polling now stops for good on any 4xx (a bad API key was polled forever, as the 400/404 check never matched the error it was given), and the repository is told the connection failed
  - a context change while a poll is in flight now fetches for the new context, rather than being answered by the old context's response
  - polling no longer stays busy for ever when the browser's local cache satisfies a poll, which stopped every later poll
  - a poll that fails with no further poll scheduled (an interval of 0, or passive polling) now rejects, rather than never settling
  - passive polling with an interval of 0 polls once, rather than on every evaluation
  - a response that is not an array of environments is rejected (and retried) instead of being applied; absent or null features mean none, and an empty array of environments is an empty set of features rather than a failure
  - a streaming `edge.stale` config event, whatever its value, closes the stream for good; it was read as a number of seconds to wait before reconnecting

- 78e9f71: Readiness follows the FeatureHub protocol, with a new `Readyness.Stale` state: features are held and keep being resolved, but may not be current.
  - A failure **after** features have been received makes readiness `Stale`, not `Failed`, and the last features keep being resolved. `Failed` now means only that the connection failed before any features arrived, and it is final.
  - A server-evaluated key's context change goes from `Ready` to `Stale` until the new context's features arrive, instead of `NotReady` (the old features are still held).
  - A stale environment (a 236 when polling, `edge.stale` when streaming) makes readiness `Stale` for good.
  - The repository exposes `connectionFailed` and `environmentStale`, and `waitForReady` returns as soon as nothing more can arrive.
  - A features notification that is not a list is ignored, and features without a version or a type are skipped.

  The React `FeatureHub` component renders its children while readiness is `Ready` or `Stale`, so a context change no longer unmounts the app until the new context's features arrive.

  If you check `readiness === Readyness.Failed` to detect a lost connection, also check for `Readyness.Stale` (with `connectionFailed`).

- 8188272: The feature snapshot client makes one request at a time, and keeps one poll timer, when several context changes wait on a request in flight. Before, they could all start a request when it finished, leaving two polling timers running for good (one of them still polling after `close()`).
- 78e9f71: Streaming fixes, following the FeatureHub protocol:
  - Node: the `x-featurehub` header (the context of a server-evaluated key) is now sent when streaming. The `eventsource` library ignores a `headers` option since v3, so Edge evaluated without the context and returned the wrong values with no error.
  - Connection errors are classified as the protocol says: any 4xx, a `failure` event, or a browser `EventSource` closing (which hides the status) stops streaming for good and tells the repository the connection failed. A 5xx, or a response that is not an event stream, is temporary: Node reconnects with a growing, configurable backoff (`FeatureHubEventSourceClient.reconnectPolicy`). A dropped connection the event source re-establishes itself is a bye. Previously any error before the first features was a permanent failure, any 5xx above 504 was too, and in Node the HTTP status was never read.

- 78e9f71: NUMBER strategy attributes are now strict: a value is a number only if it is a finite number, or a string that is exactly a decimal integer or float (`12`, `-5`, `2.5`). Strings such as `12abc`, `1e3`, `0x10`, ` 3`, `1,000` or `Infinity` were read with `parseInt` / `parseFloat` and could match; now a supplied value that is not a number never matches (`NOT_EQUALS` and `EXCLUDES` included), and strategy values that are not numbers are ignored. A strategy with neither a percentage nor attributes no longer stops the percentage strategies after it from matching. The SDK now runs the FeatureHub golden fixture of rollout strategy results in its tests.
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [8188272]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [8188272]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [8188272]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [8188272]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
- Updated dependencies [78e9f71]
  - featurehub-javascript-core-sdk@2.1.0

## 2.0.2

### Patch Changes

- e193e87: Create the usage adapter once per repository rather than on every `repository()` call. Because `newContext()` calls `repository()`, every context previously registered a usage stream that was never removed, so feature evaluation fanned out over an ever-growing list of listeners and got progressively slower for the life of the process.
- Updated dependencies [e193e87]
- Updated dependencies [90db9f7]
  - featurehub-javascript-core-sdk@2.0.3

## 2.0.1

### Patch Changes

- be61eae: ensure ^ versions
- Updated dependencies [be61eae]
- Updated dependencies [11081d6]
- Updated dependencies [be61eae]
  - featurehub-javascript-core-sdk@2.0.1

## 2.0.0

### Major Changes

- 5c4cee5: Major SDK release for the 2.0 release

### Patch Changes

- Updated dependencies [5c4cee5]
  - featurehub-javascript-core-sdk@2.0.0

## 2.0.0-rc1.0

### Major Changes

- 5c4cee5: Major SDK release for the 2.0 release

### Patch Changes

- Updated dependencies [5c4cee5]
  - featurehub-javascript-core-sdk@2.0.0-rc1.0

#### 1.5.0

- extract all shared code into `core` module, leaving only browser specific logic
  in `client`. `client` now depends on `core` and `node` now depends on `core` rather
  than `client` so there are no window objects.
- swap to `fetch` as the standard for all HTTP/s communication across the board
- using browser or node native `crypto` library to generate sha256s
- swapped to pnpm to generate more secure packages
- updates to react and solid sdk's to recognize lazy initialisation
- fixed issue with complex strategies with percentage evaluation
- address issue with local storage caching of non-generic attributes

#### 1.4.0

- polling functionality changed to ensure double polling doesn't happen when the context is changed, but as node
  relies on client-sdk, we have to bump the versions.

#### 1.3.3

- listeners were not being fired when added to contexts that matched strategies. [bugfix](https://github.com/featurehub-io/featurehub-javascript-sdk/issues/196)
- all the getX methods on the Context now have defaults, so you can say fhContext.getFlag("feature", false) and if it isn't set or doesn't exist, it will return false. This is an optional field so it doesn't break existing code. (feature)
- set murmur3 hash seed value to 0 to be consistent with all SDK apis [bugfix](https://github.com/featurehub-io/featurehub/issues/1109).

#### 1.3.2

- Delete feature returns version zero which was being prevented from action by 1.3.1

#### 1.3.1

- Edge case where a feature is retired and then unretired immediately, this _can_ cause the feature to stay deleted.

#### 1.3.0

- This surfaces a fully statically typed API for Typescript clients who enforce it. Of particular interest
  is the places where `undefined` can be returned.
- Uses the featurehub-javascript-client-sdk v 1.3.0

#### 1.2.0

- update dependency to use featurehub-javascript-client-sdk v 1.2.0
- documentation update

#### 1.1.7

- Support multiple attribute values per custom evaluated key.
- Support a .value method on all SDKs (contributed by Daniel Sanchez (@thedanchez))
- fix an issue with Fastly support (contextSha=0 query parameter). This is the minimum SDK version required for Fastly support.

#### 1.1.6

- Resolve issue with cache control header [Github issues](https://github.com/featurehub-io/featurehub-javascript-sdk/issues/23)
- Change to interfaces instead of classes for models, and match the OpenAPI current definition
- Add support for deregistering feature and readiness listeners (ready for React SDK)
- Deprecate the readyness listener for a readiness listener
- Add support for stale environments [GitHub PR](https://github.com/featurehub-io/featurehub-javascript-sdk/pull/78)

#### 1.1.5

- Support for adding custom headers [GitHub issues](https://github.com/featurehub-io/featurehub-javascript-sdk/issues/32), [GitHub PR](https://github.com/featurehub-io/featurehub-javascript-sdk/pull/44)
- Fix bug in catch and release mode when feature value would not update if another feature state was changed [GitHub PR](https://github.com/featurehub-io/featurehub-javascript-sdk/pull/70)

#### 1.1.4

- Bump eventsource dependency (critical security alert)

#### 1.1.3

- Fix a bug when deleted features are not picked up on polling SDK requests [GitHub issue](https://github.com/featurehub-io/featurehub-javascript-sdk/issues/20)

- Fix to allow Cache Control headers to be set on Edge and be honoured by a client (only relevant for FeatureHub versions >= 1.5.7) [GitHub issue](https://github.com/featurehub-io/featurehub-javascript-sdk/issues/17)

#### 1.1.2

- Bump dependency version

#### 1.1.1

- Provided additional getters to get feature values and properties [GitHub issue](https://github.com/featurehub-io/featurehub-javascript-sdk/issues/4). If using Typescript, please upgrade your project to typescript v4.3+
- Updated links to examples and documentation as the SDK has been split into a separate repository

#### 1.0.10

- Fix a bug related to Catch & Release mode [GitHub issue](https://github.com/featurehub-io/featurehub/issues/648)

#### 1.0.9

- Enabled e-tag support

#### 1.0.8

- Decrease sdk size by replacing ip6addr.ts with netmask package.

#### 1.0.7

- Support static flag evaluation [GitHub issue](https://github.com/featurehub-io/featurehub/issues/497)
- Decrease sdk size by replacing semver with semver-compare [GitHub issue](https://github.com/featurehub-io/featurehub/issues/498)

#### 1.0.6

- Fix to the SSE client to prevent excess of connections to the server.

#### 1.0.5

- Fix an issue with the polling client

#### 1.0.4

- Documentation updates

#### 1.0.3

- Bugfix: Edge server urls passed to the config that include '/feature' should be processed correctly

#### 1.0.2

- Documentation updates

#### 1.0.1

- Symlink readme file from featurehub-javascript-client-sdk

#### 1.0.0

- Move from featurehub-eventsource-sdk + featurehub-repository, split out nodejs into its own repository to allow
  Angular & Vue to use this library.
