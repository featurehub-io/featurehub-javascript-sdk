import type { ClientContext, ContextRecord } from "./client_context";
import type { EvaluatedFeature } from "./evaluated_feature";
import {
  type CatchReleaseListenerHandler,
  fhLog,
  type ReadinessListenerHandle,
} from "./feature_hub_config";
import type { FeatureStateHolder } from "./feature_state";
import { FeatureStateBaseHolder } from "./feature_state_holders";
import {
  ConnectionEvent,
  type ConnectionEventListener,
  type PostLoadNewFeatureStateAvailableListener,
  type RawUpdateFeatureListener,
  Readyness,
  type ReadynessListener,
} from "./featurehub_repository";
import type { FeatureValueInterceptor } from "./interceptors";
import type { InternalFeatureRepository } from "./internal_feature_repository";
import { ListenerUtils } from "./listener_utils";
// leave this here, prevents circular deps
import {
  type FeatureRolloutStrategy,
  type FeatureState,
  FeatureValueType,
  SSEResultState,
} from "./models";
import { Applied, ApplyFeature } from "./strategy_matcher";
import {
  defaultUsageProvider,
  FeatureHubUsageValue,
  type UsageEvent,
  type UsageEventListener,
  type UsageProvider,
} from "./usage/usage";

export class ClientFeatureRepository implements InternalFeatureRepository {
  private hasReceivedInitialState = false;
  // a server-evaluated key's context is changing: the next full set is the new context's, applied at once
  private _contextChanging = false;
  private _connectionFailed = false;
  private _environmentStale = false;
  // indexed by key as that what the user cares about
  private features = new Map<string, FeatureStateBaseHolder>();
  private readynessState: Readyness = Readyness.NotReady;
  private _readinessListeners: Map<number, ReadynessListener> = new Map<
    number,
    ReadynessListener
  >();
  private _connectionEventListeners: Map<number, ConnectionEventListener> = new Map<
    number,
    ConnectionEventListener
  >();
  private _listenerCounter = 1;
  private _usageStreams: Map<number, UsageEventListener> = new Map<number, UsageEventListener>();
  private _rawUpdateListeners: Map<number, RawUpdateFeatureListener> = new Map<
    number,
    RawUpdateFeatureListener
  >();
  private _catchAndReleaseMode = false;
  // a full set, or a failure, has come from somewhere other than a store
  private _connectionHasAnswered = false;
  // indexed by id
  private _catchReleaseStates = new Map<string, FeatureState>();
  // the ids of those that came in a full set from the source, so replace another feature with their key
  private _catchReleaseReplaces = new Set<string>();
  private _contextHeader: string | undefined;

  /** see InternalFeatureRepository.onlySource */
  public onlySource: string | undefined;
  /** see InternalFeatureRepository.absentFeatureRead */
  public absentFeatureRead: (() => void) | undefined;
  private _newFeatureStateAvailableListeners: Map<
    number,
    PostLoadNewFeatureStateAvailableListener
  > = new Map<number, PostLoadNewFeatureStateAvailableListener>();
  private _matchers: Array<FeatureValueInterceptor> = [];
  private readonly _applyFeature: ApplyFeature;
  private _catchReleaseCheckForDeletesOnRelease?: FeatureState[];
  private _usageProvider: UsageProvider = defaultUsageProvider;

  constructor(applyFeature?: ApplyFeature) {
    this._applyFeature = applyFeature || new ApplyFeature();
  }

  registerUsageStream(listener: UsageEventListener): number {
    const counter = this._listenerCounter++;

    this._usageStreams.set(counter, listener);

    return counter;
  }

  get featureKeys(): Array<string> {
    return this.features
      .values()
      .filter((f) => !f.isPhantom)
      .map((f) => f.key)
      .toArray();
  }

  removeUsageStream(handler: number): void {
    this._usageStreams.delete(handler);
  }

  registerRawUpdateFeatureListener(listener: RawUpdateFeatureListener): number {
    const counter = this._listenerCounter++;
    this._rawUpdateListeners.set(counter, listener);
    if (this._contextHeader !== undefined) {
      void this.tellContext(listener, this._contextHeader);
    }
    return counter;
  }

  removeRawUpdateFeatureListener(handler: number): void {
    this._rawUpdateListeners.delete(handler);
  }

  get serverProvidedFeatureKeys(): Array<string> {
    return this.features
      .values()
      .filter((f) => f.exists)
      .map((f) => f.key)
      .toArray();
  }

  public set usageProvider(provider: UsageProvider) {
    this._usageProvider = provider;
  }

  get usageProvider(): UsageProvider {
    return this._usageProvider;
  }

  public apply(
    strategies: Array<FeatureRolloutStrategy>,
    key: string,
    featureValueId: string,
    context: ClientContext,
    nowMs?: number,
  ): Applied {
    return this._applyFeature.apply(strategies, key, featureValueId, context, nowMs);
  }

  public get readyness(): Readyness {
    return this.readynessState;
  }

  public notify(state: SSEResultState, data: unknown, source: string) {
    fhLog.trace(`received ${state} from ${source} ${JSON.stringify(data ?? "<none>")}`);

    if (state !== null && state !== undefined) {
      switch (state) {
        case SSEResultState.Ack: // do nothing, expect state shortly
        case SSEResultState.Bye: // do nothing, we expect a reconnection shortly
          break;
        case SSEResultState.DeleteFeature:
          this.deleteHeldUpdate(data as FeatureState);
          this.deleteFeature(data as FeatureState);
          this._rawUpdateListeners
            .values()
            .forEach(
              (rul) =>
                void Promise.resolve().then(() => rul.deleteFeature(data as FeatureState, source)),
            );
          break;
        case SSEResultState.Failure:
          this._connectionHasAnswered = true;
          this.connectionFailedPermanently();
          break;
        case SSEResultState.Feature:
          {
            const fs = data as FeatureState;
            if (!ClientFeatureRepository.isValidFeature(fs)) {
              fhLog.error(`ignoring an invalid feature from ${source}`);
              break;
            }

            if (this._catches(source)) {
              this._catchUpdatedFeatures([fs], false, source);
            } else {
              if (this.featureUpdate(fs)) {
                this.triggerNewStateAvailable();
              }
            }

            this._rawUpdateListeners
              .values()
              .forEach((rul) => void Promise.resolve().then(() => rul.processUpdate(fs, source)));
          }
          break;
        case SSEResultState.Features:
          {
            if (!Array.isArray(data)) {
              // not a full set: removing every feature not in it would empty the repository
              fhLog.error(`ignoring a features notification from ${source} that is not a list`);
              break;
            }

            const features = (data as FeatureState[]).filter(
              ClientFeatureRepository.isValidFeature,
            );
            const fromStore = ClientFeatureRepository.isStore(source);
            // FeatureHub's first features replace a store's, rather than being held back
            const catches = this._connectionHasAnswered && this._catches(source);
            if (!fromStore) this._connectionHasAnswered = true;
            if (this.hasReceivedInitialState && catches && !this._contextChanging) {
              this._catchUpdatedFeatures(features, true, source);
              this._rawUpdateListeners
                .values()
                .forEach(
                  (rul) => void Promise.resolve().then(() => rul.processUpdates(features, source)),
                );
            } else {
              if (this._contextChanging) {
                // for the previous context: releasing them would put its values back
                this.discardHeldUpdates();
              }
              let updated = false;
              const only = source === this.onlySource;
              const replaces = only || !fromStore;
              ClientFeatureRepository.onePerKey(features, source).forEach(
                (f) => (updated = this.featureUpdate(f, replaces, only) || updated),
              );
              this._checkForDeletedFeatures(features);
              this._rawUpdateListeners
                .values()
                .forEach(
                  (rul) => void Promise.resolve().then(() => rul.processUpdates(features, source)),
                );
              const firstState = !this.hasReceivedInitialState;
              const wasContextChanging = this._contextChanging;
              this.hasReceivedInitialState = true;
              this._contextChanging = false;
              // a store's features are the new context's too, and as at the start, FeatureHub's first ones replace them
              if (fromStore && wasContextChanging) this._connectionHasAnswered = false;

              const readinessChanged = this.setReadiness(this.readinessAfterFullSet());
              if (firstState || readinessChanged) {
                this.broadcastReadynessState(firstState);
              }

              if (!firstState && updated && !wasContextChanging) {
                this.triggerNewStateAvailable();
              }
            }
          }
          break;
        default:
          break;
      }
    }
  }

  private discardHeldUpdates(): void {
    this._catchReleaseStates.clear();
    this._catchReleaseReplaces.clear();
    this._catchReleaseCheckForDeletesOnRelease = undefined;
  }

  private static isStore(source: string): boolean {
    return source.endsWith("-store");
  }

  /**
   * Whether catch-and-release holds an update back. A store's do not count until FeatureHub has answered, so with a
   * read-only config, whose features only ever come from one, none is (feature-store.yaml repository_rules)
   */
  private _catches(source: string): boolean {
    return (
      this._catchAndReleaseMode &&
      (this._connectionHasAnswered || !ClientFeatureRepository.isStore(source))
    );
  }

  /**
   * We have a whole list of all the features come in, we need to make sure that none of the
   * features we have been deleted. If they have, we need to remove them like we received a delete request.
   *
   * @param features
   * @private
   */
  private _checkForDeletedFeatures(features: FeatureState[]) {
    const featureMatch = new Map(this.features);

    features.forEach((f) => featureMatch.delete(f.key));

    if (featureMatch.size > 0) {
      for (const k of featureMatch.keys()) {
        this.deleteFeature({ key: k } as FeatureState);
      }
    }
  }

  public addValueInterceptor(matcher: FeatureValueInterceptor): void {
    this._matchers.push(matcher);
  }

  public close(): void {
    this._matchers.forEach((m) => m.close?.());
    this._matchers.length = 0;
    // these might try and unregister themselves as we close them.
    [...this._rawUpdateListeners.values()].forEach(
      (l) => void Promise.resolve().then(() => l.close()),
    );
    this._rawUpdateListeners.clear();
  }

  public valueInterceptorMatched(
    key: string,
    featureState?: FeatureState,
  ): [boolean, string | boolean | number | undefined] {
    for (const matcher of this._matchers) {
      const [matched, value] = matcher.matched(key, this, featureState);

      if (matched) {
        return [true, value];
      }
    }

    return [false, undefined];
  }

  public addPostLoadNewFeatureStateAvailableListener(
    listener: PostLoadNewFeatureStateAvailableListener,
  ): CatchReleaseListenerHandler {
    const pos = ListenerUtils.newListenerKey(this._newFeatureStateAvailableListeners);

    this._newFeatureStateAvailableListeners.set(pos, listener);

    if (this._catchReleaseStates.size > 0) {
      listener(this);
    }

    return pos;
  }

  public removePostLoadNewFeatureStateAvailableListener(
    listener: PostLoadNewFeatureStateAvailableListener | CatchReleaseListenerHandler,
  ) {
    ListenerUtils.removeListener(this._newFeatureStateAvailableListeners, listener);
  }

  public addReadynessListener(listener: ReadynessListener): ReadinessListenerHandle {
    return this.addReadinessListener(listener);
  }

  public addReadinessListener(
    listener: ReadynessListener,
    ignoreNotReadyOnRegister?: boolean,
  ): ReadinessListenerHandle {
    const pos = ListenerUtils.newListenerKey(this._readinessListeners);

    this._readinessListeners.set(pos, listener);

    if (
      !ignoreNotReadyOnRegister ||
      (ignoreNotReadyOnRegister && this.readynessState != Readyness.NotReady)
    ) {
      // always let them know what it is in case its already ready
      listener(this.readynessState, this.hasReceivedInitialState);
    }

    return pos;
  }

  public addConnectionEventListener(listener: ConnectionEventListener): ReadinessListenerHandle {
    const pos = ListenerUtils.newListenerKey(this._connectionEventListeners);
    this._connectionEventListeners.set(pos, listener);

    // an event that has already happened is told at once, so a listener added late misses nothing
    if (this._connectionFailed)
      this.tellConnectionEvent(listener, ConnectionEvent.ConnectionFailed);
    if (this._environmentStale)
      this.tellConnectionEvent(listener, ConnectionEvent.EnvironmentStale);

    return pos;
  }

  public removeConnectionEventListener(
    listener: ConnectionEventListener | ReadinessListenerHandle,
  ): void {
    ListenerUtils.removeListener(this._connectionEventListeners, listener);
  }

  private broadcastConnectionEvent(event: ConnectionEvent): void {
    this._connectionEventListeners.forEach((l) => this.tellConnectionEvent(l, event));
  }

  private tellConnectionEvent(listener: ConnectionEventListener, event: ConnectionEvent): void {
    try {
      listener(event);
    } catch (e) {
      fhLog.error("a connection event listener failed", e);
    }
  }

  removeReadinessListener(listener: ReadynessListener | ReadinessListenerHandle) {
    ListenerUtils.removeListener(this._readinessListeners, listener);
  }

  /**
   * A server-evaluated key's context is changing. The features held are still resolved, but they are for
   * the old context: Ready becomes Stale (never NotReady) until the new context's full set arrives.
   */
  notReady(): void {
    this._contextChanging = true;

    if (this.readynessState === Readyness.Ready && this.setReadiness(Readyness.Stale)) {
      this.broadcastReadynessState(false);
    }
  }

  async contextChanged(header: string): Promise<void> {
    this._contextHeader = header;
    await Promise.all(
      [...this._rawUpdateListeners.values()].map((listener) => this.tellContext(listener, header)),
    );
  }

  private async tellContext(listener: RawUpdateFeatureListener, header: string): Promise<void> {
    try {
      await listener.contextChanged?.(header);
    } catch (e) {
      fhLog.error("a listener failed to follow the change of context", e);
    }
  }

  public get connectionFailed(): boolean {
    return this._connectionFailed;
  }

  public get environmentStale(): boolean {
    return this._environmentStale;
  }

  public markEnvironmentStale(): void {
    if (this._environmentStale) return;

    this._environmentStale = true;
    fhLog.trace("environment is stale, no more updates will arrive");

    if (this.hasReceivedInitialState && this.setReadiness(Readyness.Stale)) {
      this.broadcastReadynessState(false);
    }

    // its own event, whatever readiness did (it may already be Stale, during a context change)
    this.broadcastConnectionEvent(ConnectionEvent.EnvironmentStale);
  }

  /**
   * The connection has permanently failed. Before any full set of features: Failed (final). After: Stale,
   * and the last features keep being resolved.
   */
  private connectionFailedPermanently(): void {
    if (this._connectionFailed) return;

    this._connectionFailed = true;

    const readiness = this.hasReceivedInitialState ? Readyness.Stale : Readyness.Failed;
    if (this.setReadiness(readiness) && !this._catchAndReleaseMode) {
      this.broadcastReadynessState(false);
    }

    // its own event, whatever readiness did (it may already be Stale, during a context change)
    this.broadcastConnectionEvent(ConnectionEvent.ConnectionFailed);
  }

  private readinessAfterFullSet(): Readyness {
    if (this.readynessState === Readyness.Failed) {
      return Readyness.Failed; // final
    }

    // nothing will bring the features up to date again
    return this._connectionFailed || this._environmentStale ? Readyness.Stale : Readyness.Ready;
  }

  /** returns true if readiness changed */
  private setReadiness(readiness: Readyness): boolean {
    if (this.readynessState === readiness) return false;

    this.readynessState = readiness;
    return true;
  }

  /** a feature without a key, version or type is invalid: it is not applied, and in a full set its key
   * counts as not in the set */
  private static isValidFeature(f: FeatureState | undefined | null): f is FeatureState {
    return (
      f !== undefined &&
      f !== null &&
      f.key !== undefined &&
      f.version !== undefined &&
      f.version !== null &&
      f.type !== undefined &&
      f.type !== null
    );
  }

  public broadcastReadynessState(firstState: boolean): void {
    // if there are usage listeners, give them all the features
    if (this._usageStreams.size) {
      const ready = this.usageProvider.createUsageCollectionEvent();

      ready.eventName = "readyness";
      ready.featureValues = this.features
        .values()
        .map((fs) => FeatureHubUsageValue.fromFeature(fs.internalGetValue(false)))
        .filter((s) => s !== undefined)
        .toArray();

      this._usageStreams.values().forEach((v) => v(ready));
    }

    this._readinessListeners.forEach((l) => l(this.readynessState, firstState));
  }

  public simpleFeatures(): Map<string, string | undefined> {
    const vals = new Map<string, string | undefined>();

    this.features.forEach((value, key) => {
      if (value.exists) {
        // only include valid features
        let val: any;
        switch (
          value.getType() // we need to pick up any overrides
        ) {
          case FeatureValueType.Boolean:
            val = value.flag ? "true" : "false";
            break;
          case FeatureValueType.String:
            val = value.str;
            break;
          case FeatureValueType.Number:
            val = value.num;
            break;
          case FeatureValueType.Json:
            val = value.rawJson;
            break;
          default:
            val = undefined;
        }
        vals.set(key, val === undefined ? val : val.toString());
      }
    });

    return vals;
  }

  public hasFeature(key: string): undefined | FeatureStateHolder {
    return this.features.get(key);
  }

  public feature(key: string): FeatureStateHolder {
    let holder = this.features.get(key);

    if (holder === undefined) {
      holder = new FeatureStateBaseHolder(this, key);
      this.features.set(key, holder);
    }

    return holder;
  }

  // deprecated
  public getFeatureState(key: string): FeatureStateHolder {
    return this.feature(key);
  }

  get catchAndReleaseMode(): boolean {
    return this._catchAndReleaseMode;
  }

  set catchAndReleaseMode(value: boolean) {
    if (this._catchAndReleaseMode !== value && !value) {
      this.release(true);
    }
    this._catchAndReleaseMode = value;
  }

  public async release(disableCatchAndRelease?: boolean): Promise<void> {
    while (
      this._catchReleaseStates.size > 0 ||
      this._catchReleaseCheckForDeletesOnRelease !== undefined
    ) {
      const states = [...this._catchReleaseStates.values()];
      const replaces = new Set(this._catchReleaseReplaces);
      this._catchReleaseStates.clear(); // remove all existing items
      this._catchReleaseReplaces.clear();
      states.forEach((fs) => this.featureUpdate(fs, replaces.has(fs.id)));
      if (this._catchReleaseCheckForDeletesOnRelease) {
        this._checkForDeletedFeatures(this._catchReleaseCheckForDeletesOnRelease);
        this._catchReleaseCheckForDeletesOnRelease = undefined;
      }
    }

    if (disableCatchAndRelease === true) {
      this._catchAndReleaseMode = false;
    }
  }

  public getFlag(key: string): boolean | undefined {
    return this.feature(key).getFlag();
  }

  public getString(key: string): string | undefined {
    return this.feature(key).getString();
  }

  public getJson(key: string): string | undefined {
    return this.feature(key).getRawJson();
  }

  public getNumber(key: string): number | undefined {
    return this.feature(key).getNumber();
  }

  public isSet(key: string): boolean {
    return this.feature(key).isSet();
  }

  /**
   * Two of the environments of several API keys can have features with the same key: the higher version is used, and
   * the last of those with the same one. A shared store has one environment's: two are a feature deleted and made
   * again, which comes last.
   */
  private static onePerKey(features: FeatureState[], source: string): FeatureState[] {
    const lastWins = ClientFeatureRepository.isStore(source);
    const byKey = new Map<string, FeatureState>();
    for (const f of features) {
      const other = byKey.get(f.key);
      if (!other || lastWins || f.version! >= other.version!) byKey.set(f.key, f);
    }
    return byKey.size === features.length ? features : [...byKey.values()];
  }

  private _catchUpdatedFeatures(features: FeatureState[], isFullList: boolean, source: string) {
    let updatedValues = false;

    if (isFullList) {
      // we have to keep track of all of them because we need to know which ones to delete
      // and the catch release state needs to keep track of only the latest version and make sure
      // it updates the right data
      this._catchReleaseCheckForDeletesOnRelease = features;
      features = ClientFeatureRepository.onePerKey(features, source);
    }

    if (features && features.length > 0) {
      features.forEach((f) => {
        const existingFeature = this.features.get(f.key);
        const another =
          isFullList &&
          !ClientFeatureRepository.isStore(source) &&
          ClientFeatureRepository.isAnotherFeature(existingFeature?.getFeatureState(), f);
        if (isFullList) {
          // an update held for a feature that has since been deleted, and made again with its key
          for (const [id, held] of this._catchReleaseStates) {
            if (held.key === f.key && ClientFeatureRepository.isAnotherFeature(held, f)) {
              this._catchReleaseStates.delete(id);
              this._catchReleaseReplaces.delete(id);
            }
          }
        }
        if (another) this._catchReleaseReplaces.add(f.id);
        if (
          !existingFeature ||
          !existingFeature.exists ||
          another ||
          (existingFeature.getKey() &&
            f.version! > (existingFeature.getFeatureState()?.version || -1))
        ) {
          const fs = this._catchReleaseStates.get(f.id);
          if (fs == null) {
            this._catchReleaseStates.set(f.id, f);
            updatedValues = true;
          } else {
            // check it is newer
            if (fs.version === undefined || (f.version !== undefined && f.version > fs.version)) {
              this._catchReleaseStates.set(f.id, f);
              updatedValues = true;
            }
          }
        }
      });
    }
    if (updatedValues) {
      this.triggerNewStateAvailable();
    }
  }

  private triggerNewStateAvailable(): void {
    if (this.hasReceivedInitialState) {
      this._newFeatureStateAvailableListeners.forEach((l) => {
        try {
          l(this);
        } catch (e) {
          fhLog.log("failed", e);
        }
      });
    }
  }

  /** a feature's id never changes, so the same key with another id is a feature deleted and made again */
  private static isAnotherFeature(held: FeatureState | undefined, incoming: FeatureState): boolean {
    return !!held?.id && !!incoming.id && held.id !== incoming.id;
  }

  /**
   * Applies a feature unless the one held is newer.
   *
   * @param fs - the feature
   * @param replacesAnother - another feature with its key is replaced whatever the versions, as the source's full set
   * says which there is. An out-of-date store, or a late single update, may still have the old one
   * @param always - it is applied whatever the versions
   */
  private featureUpdate(fs: FeatureState, replacesAnother = false, always = false): boolean {
    if (fs === undefined || fs.key === undefined) {
      return false;
    }

    let holder = this.features.get(fs.key);
    if (holder === undefined) {
      const newFeature = new FeatureStateBaseHolder(this, fs.key, holder);

      this.features.set(fs.key, newFeature);

      holder = newFeature;
    } else if (holder.getFeatureState() !== undefined) {
      const fState = holder.getFeatureState()!;
      const replaces =
        always || (replacesAnother && ClientFeatureRepository.isAnotherFeature(fState, fs));
      if (!replaces && fs.version! < fState.version!) {
        return false;
      }
    }

    return holder.setFeatureState(fs);
  }

  /** A delete is of the feature with its id, as another may have been made with the key since; with no id, of its key */
  private static isDeleted(held: FeatureState | undefined, deleted: FeatureState): boolean {
    if (!held) return false;
    return held.id && deleted.id ? held.id === deleted.id : held.key === deleted.key;
  }

  /** releasing an update held back for a deleted feature would bring the feature back */
  private deleteHeldUpdate(deleted: FeatureState) {
    for (const [id, held] of this._catchReleaseStates) {
      if (
        ClientFeatureRepository.isDeleted(held, deleted) &&
        (!deleted.version || deleted.version >= held.version!)
      ) {
        this._catchReleaseStates.delete(id);
        this._catchReleaseReplaces.delete(id);
      }
    }
  }

  private deleteFeature(featureState: FeatureState) {
    const holder = [...this.features.values()].find((h) =>
      ClientFeatureRepository.isDeleted(h.getFeatureState(), featureState),
    );

    // because of parallelism we can receive retired features after they have been unretired
    // so we need to check their versions. An actual deleted feature however will have a version of 0
    // and a feature value created as retired will also have a version of zero.
    if (
      holder &&
      (featureState.version === undefined ||
        featureState.version === 0 ||
        featureState.version >= holder.version)
    ) {
      holder.setFeatureState(undefined);
    }
  }

  public used(
    value: EvaluatedFeature,
    attrs: ContextRecord | undefined,
    userKey: string | undefined,
  ): void {
    const usageProvider = this.usageProvider;
    if (usageProvider) {
      // in testing with substitutions this can be undefined
      this.recordUsageEvent(
        usageProvider.createUsageFeature(FeatureHubUsageValue.fromFeature(value)!, attrs, userKey),
      );
    }
  }

  public recordUsageEvent(event: UsageEvent): void {
    this._usageStreams.values().forEach((v) => v(event));
  }
}
