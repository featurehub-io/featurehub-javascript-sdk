# featurehub-store-redis

## 1.1.0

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

- 38e6af0: Read-only mode (FeatureHub feature store specification 1.4.0): a process can get its features from Redis alone, with no connection to FeatureHub and without writing to Redis. Something else has to keep Redis up to date.
  - `EdgeFeatureHubConfig.readOnly(apiKey)` creates the config, and a Redis store created with it only reads. The key must be client-evaluated.
  - Redis is checked for changes every 5 seconds, or the store's `refreshTimeout`, whose default is otherwise still 300.
  - If Redis is empty or out of reach, the store keeps trying. Features already loaded stay.
  - The OpenFeature Node provider has a `readOnly` option, used with a `configFactory`.
  - Catch-and-release no longer holds back a store's features before FeatureHub has answered.

### Patch Changes

- 6fb05c0: If Redis was empty when the store started, and FeatureHub's complete set then could not be written, the next attempt to write it removed features another process had stored in the meantime. They are now kept, whether FeatureHub's set came while the store was connecting or after. A refresh writes a set that came after only while Redis still has no features, and otherwise loads what is there.

  If FeatureHub sent one feature again at the same version (locked, say) while the store was connecting, the older copy was written. The newest one is now.

  A feature that FeatureHub deletes by its key no longer comes back if only a write that failed had seen it in Redis.

- 92d8f52: The Redis store follows the FeatureHub feature store specification 1.3.0:
  - Features deleted from FeatureHub are removed from Redis. A complete set of features that only left some out was not written, and a deletion could be lost if another process had written first, so deleted features stayed in Redis and were loaded by any process that started later. A feature another process has added since is kept.
  - Redis operations run one at a time and in order. Updates arriving close together could overwrite each other.
  - `close()` stops following the repository and disconnects from Redis, once the updates already received are written. It used to leave the connection open, which kept the process running. A closed store cannot be used again.
  - Losing the connection to Redis no longer ends the process. The error is logged, the client reconnects, and an interrupted update is retried. A refresh, including the one on reconnecting, only reads: if Redis comes back without the features, FeatureHub's next update writes them. `connected` is false meanwhile.
  - A store that cannot connect when it is constructed logs the error. It used to be an unhandled rejection, which ends the process.
  - The store follows FeatureHub from the start, not only once Redis has connected. If FeatureHub answered first, its complete set was never written, and the next update wrote a single feature, which any process that started later took for the complete set. A single feature is no longer written to an empty Redis without the rest, and the older features in Redis no longer replace newer ones from FeatureHub.
  - A newer feature another process wrote reaches this process at the next refresh even if this one has written to Redis since. It was taken as already seen, so a process without a FeatureHub connection kept the old value.
  - A feature deleted from FeatureHub no longer comes back if the deletion could not be written to Redis. The next update that is written removes it.
  - Features from another store, such as a local YAML file, are not written to Redis.
  - `init()` attaches only once, however often it is called.
  - It refuses to initialise without an API key: the Redis keys are named by its environment, so every config without one shared the same keys.
  - The sha orders feature ids by code unit, not by locale, so that it is the same in every SDK.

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
