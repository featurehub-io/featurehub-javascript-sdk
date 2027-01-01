import type { ClientContext, ContextRecord } from "./client_context";
import { closeAll } from "./close_all";
import type { EvaluatedFeature } from "./evaluated_feature";
import {
  type CatchReleaseListenerHandler,
  fhLog,
  type ReadinessListenerHandle,
} from "./feature_hub_config";
import {
  deletedFeature,
  type FeatureUpdateOrigin,
  isSameFeature,
  isStoreSource,
  isValidFeature,
  updatedFeatures,
} from "./feature_set";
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
import type { ContextReceiver, InternalFeatureRepository } from "./internal_feature_repository";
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

const LOCAL_YAML_STORE = "local-yaml-store";

// what a feature's key can be: a URL, say, has other characters
const LOGGABLE_KEY = /^[\w.-]+$/;

/** the features' keys and versions, and nothing else: what is not a feature could be a URL, with an API key */
function loggable(data: unknown): string {
  return (Array.isArray(data) ? data : [data])
    .filter(
      (f) =>
        typeof f?.key === "string" && LOGGABLE_KEY.test(f.key) && typeof f.version === "number",
    )
    .map((f) => `${f.key} v${f.version}`)
    .join(", ");
}

export class ClientFeatureRepository implements InternalFeatureRepository {
  private hasReceivedInitialState = false;
  // a server-evaluated key's context is changing: the next full set is the new context's, applied at once
  private _contextChanging = false;
  private _connectionFailed = false;
  private _environmentStale = false;
  // counts the connections that took another's place: what an earlier one was told is no longer true
  private _replacements = 0;
  // the connections being made now: see makingConnection
  private _makes: Array<{ depth: number; superseded: boolean; reports: Array<() => void> }> = [];
  private _reportDepth = 0;
  private _readinessBroadcasts = 0;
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
  // as above, for the context there is now: a store's copy of a feature may since be out of date
  private _sourceHasSentFullSet = false;
  // as above, but from the connection there is now: one that has replaced another has yet to answer
  private _contextAnswered = false;
  // FeatureHub has sent a full set, whatever the context
  private _featureHubHasSentFullSet = false;
  /** the store that is the only source has: see onlySource */
  private _onlySourceHasSentFullSet = false;
  // with updates held back by catch-and-release, the features there would be without it
  private _heldBack: Map<string, FeatureState> | undefined;
  /** readiness is Ready because of features held back since a stopped connection was replaced: those in use are older */
  private _readyOnceReleased = false;
  private _contextHeader: string | undefined;
  // counts the changes of context: after one to another and back, what the first asked for is still too late
  private _contextChanges = 0;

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
    this.reported(source, () => this.received(state, data, source));
  }

  /** see makingConnection: what a listener does meanwhile is deeper than what the connection being made reports */
  private reported(source: string, take: () => void): void {
    const making = isStoreSource(source)
      ? undefined
      : this._makes.find((make) => make.depth === this._reportDepth);
    if (making?.superseded) {
      making.reports.push(take);
      return;
    }
    this._reportDepth++;
    try {
      take();
    } finally {
      this._reportDepth--;
    }
  }

  makingConnection(): { superseded(): void; made(inUse: boolean): void } {
    const make = { depth: this._reportDepth, superseded: false, reports: [] as Array<() => void> };
    this._makes.push(make);
    return {
      superseded: () => {
        make.superseded = true;
      },
      made: (inUse) => {
        this._makes = this._makes.filter((m) => m !== make);
        if (inUse) make.reports.forEach((take) => this.reported("", take));
        else if (make.reports.length > 0) {
          fhLog.trace("ignoring what a connection reported, as it had been replaced already");
        }
      },
    };
  }

  private received(state: SSEResultState, data: unknown, source: string) {
    fhLog.trace(`received ${state} from ${source} ${loggable(data)}`);

    if (state !== null && state !== undefined) {
      switch (state) {
        case SSEResultState.Ack: // do nothing, expect state shortly
        case SSEResultState.Bye: // do nothing, we expect a reconnection shortly
          break;
        case SSEResultState.DeleteFeature:
          if (!this._holdsPreviousContext()) this.deleteFeature(data as FeatureState);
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
            if (!isValidFeature(fs)) {
              fhLog.error(`ignoring an invalid feature from ${source}`);
              break;
            }

            // queued first: a listener told below may change the context, and this is for the one before
            this._rawUpdateListeners
              .values()
              .forEach((rul) => void Promise.resolve().then(() => rul.processUpdate(fs, source)));

            const origin = this._origin(source, false);
            if (this._holdsPreviousContext()) {
              // not for those held: the new context's full set has it
            } else if (this._catches(source)) {
              this._holdBack([fs], origin);
            } else if (this._apply([fs], origin)) {
              this.triggerNewStateAvailable();
            }
          }
          break;
        case SSEResultState.Features:
          {
            if (!Array.isArray(data)) {
              // not a full set: removing every feature not in it would empty the repository
              fhLog.error(`ignoring a features notification from ${source} that is not a list`);
              break;
            }

            if (
              source === LOCAL_YAML_STORE &&
              (this._featureHubHasSentFullSet || this._onlySourceHasSentFullSet)
            ) {
              // it would remove every feature that is not in the file (feature-store.yaml yaml.store.after_featurehub)
              fhLog.warn(
                `ignoring the features of a YAML file, as ${this._featureHubHasSentFullSet ? "FeatureHub's" : "the shared store's"} have arrived`,
              );
              break;
            }

            const features = (data as FeatureState[]).filter(isValidFeature);
            // queued first, as for a single feature
            this._rawUpdateListeners
              .values()
              .forEach(
                (rul) => void Promise.resolve().then(() => rul.processUpdates(features, source)),
              );
            if (source === this.onlySource) this._onlySourceHasSentFullSet = true;
            const fromStore = isStoreSource(source);
            const origin = this._origin(source, true);
            // FeatureHub's first features replace a store's, rather than being held back
            const catches = this._connectionHasAnswered && this._catches(source);
            if (!fromStore) {
              this._connectionHasAnswered = true;
              this._sourceHasSentFullSet = true;
              this._contextAnswered = true;
              this._featureHubHasSentFullSet = true;
            }
            if (this.hasReceivedInitialState && catches && !this._contextChanging) {
              const replacements = this._replacements;
              this._holdBack(features, origin);
              // the first since a connection that had stopped for good was replaced. A listener told of them may have
              // replaced this one too, and then they were dropped
              if (
                replacements === this._replacements &&
                this.setReadiness(this.readinessAfterFullSet())
              ) {
                // unless a listener told of them has released them
                this._readyOnceReleased =
                  this._heldBack !== undefined && this.readynessState === Readyness.Ready;
                this.broadcastReadynessState(false);
              }
            } else {
              if (this._contextChanging) {
                // for the previous context: releasing them would put its values back
                this._heldBack = undefined;
                this._readyOnceReleased = false;
              }
              // before it is applied, as a listener told of a change may change the context again
              const wasContextChanging = this._contextChanging;
              this._contextChanging = false;
              const updated = this._apply(features, origin);
              const firstState = !this.hasReceivedInitialState;
              this.hasReceivedInitialState = true;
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

  /**
   * The new context's full set is still to come, so what is held is the previous one's. It goes on being served to that
   * one, and a single update would put the new context's value among it.
   */
  private _holdsPreviousContext(): boolean {
    return this._contextChanging && this.hasReceivedInitialState;
  }

  private _origin(source: string, fullSet: boolean): FeatureUpdateOrigin {
    return {
      fullSet,
      fromStore: isStoreSource(source),
      replacesAll: this._contextChanging || source === this.onlySource,
      sourceHasAnswered: this._sourceHasSentFullSet,
    };
  }

  /**
   * Whether catch-and-release holds an update back. A store's do not count until FeatureHub has answered, so with a
   * read-only config, whose features only ever come from one, none is (feature-store.yaml repository_rules)
   */
  private _catches(source: string): boolean {
    return this._catchAndReleaseMode && (this._connectionHasAnswered || !isStoreSource(source));
  }

  public addValueInterceptor(matcher: FeatureValueInterceptor): void {
    this._matchers.push(matcher);
  }

  public close(): void {
    closeAll(this._matchers, (m) => m.close?.());
    const listeners = [...this._rawUpdateListeners.values()];
    this._rawUpdateListeners.clear();
    // after the updates they have yet to be told of
    closeAll(listeners, (l) => Promise.resolve().then(() => l.close()));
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

    if (this._hasHeldBack()) {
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

  /** a listener told of it may replace the connection, and then it is not true for those after it */
  private broadcastConnectionEvent(event: ConnectionEvent, replacements: number): void {
    for (const [handle, listener] of [...this._connectionEventListeners]) {
      if (replacements !== this._replacements) return;
      if (this._connectionEventListeners.has(handle)) this.tellConnectionEvent(listener, event);
    }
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
    this._sourceHasSentFullSet = false; // what is held is for the old one
    this._contextAnswered = false;

    if (this.readynessState === Readyness.Ready && this.setReadiness(Readyness.Stale)) {
      this.broadcastReadynessState(false);
    }
  }

  get contextAnswered(): boolean {
    return this._contextAnswered && !this._contextChanging;
  }

  async contextChanged(header: string): Promise<void> {
    if (header !== this._contextHeader) this._contextChanges++;
    this._contextHeader = header;
    const change = this._contextChanges;
    await Promise.all(
      [...this._rawUpdateListeners.values()].map((listener) =>
        // one of them may change it again, and then those after it have been told of the newer one
        change === this._contextChanges ? this.tellContext(listener, header) : undefined,
      ),
    );
  }

  replacingConnection(): { made(): void; notMade(): void } {
    const heldBack = this._heldBack;
    const connectionFailed = this._connectionFailed;
    const environmentStale = this._environmentStale;
    const before = this.readynessState;
    const readyOnceReleased = this._readyOnceReleased;
    const contextAnswered = this._contextAnswered;
    // what it held back is dropped, and then what is in use is from before the one that had stopped
    const waits = before === Readyness.Failed || (before === Readyness.Ready && readyOnceReleased);

    this._replacements++;
    this._contextAnswered = false;
    this._heldBack = undefined;
    this._readyOnceReleased = false;
    this._connectionFailed = false;
    this._environmentStale = false;
    // a store may have brought features since it failed
    const waiting = this.hasReceivedInitialState ? Readyness.Stale : Readyness.NotReady;
    if (waits) this.setReadiness(waiting);
    // not if the new one has reported something since
    const stillWaiting = () => waits && this.readynessState === waiting;
    const broadcasts = this._readinessBroadcasts;

    return {
      made: () => {
        // one that a listener has replaced it with may have told them
        if (stillWaiting() && broadcasts === this._readinessBroadcasts) {
          this.broadcastReadynessState(false);
        }
      },
      notMade: () => {
        this._replacements--;
        this._contextAnswered ||= contextAnswered;
        if (this._heldBack === undefined) {
          this._heldBack = heldBack;
          this._readyOnceReleased = readyOnceReleased;
        }
        this._connectionFailed ||= connectionFailed;
        this._environmentStale ||= environmentStale;
        if (stillWaiting()) this.setReadiness(before);
        // it brought features before it failed to be made, and nothing will bring them up to date
        else if (
          (this._connectionFailed || this._environmentStale) &&
          this.readynessState === Readyness.Ready &&
          this.setReadiness(Readyness.Stale)
        ) {
          this.broadcastReadynessState(false);
        }
      },
    };
  }

  receiverForContext(header: string): ContextReceiver {
    const change = this._contextChanges;
    const inTime = this._contextHeader === undefined || this._contextHeader === header;
    const isCurrent = () => inTime && change === this._contextChanges;

    return {
      get current() {
        return isCurrent();
      },
      // the context may change while a report waits to be taken: see makingConnection
      notify: (state, data, source) =>
        this.reported(source, () => {
          if (isCurrent()) this.received(state, data, source);
          else fhLog.trace(`ignoring ${state} from ${source}, for an earlier context`);
        }),
      markEnvironmentStale: () =>
        this.reported("", () => {
          if (isCurrent()) this.environmentIsStale();
        }),
    };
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

  markEnvironmentStale(): void {
    this.reported("", () => this.environmentIsStale());
  }

  private environmentIsStale(): void {
    if (this._environmentStale) return;

    this._environmentStale = true;
    const replacements = this._replacements;
    fhLog.trace("environment is stale, no more updates will arrive");

    if (this.hasReceivedInitialState && this.setReadiness(Readyness.Stale)) {
      this.broadcastReadynessState(false);
    }

    // its own event, whatever readiness did (it may already be Stale, during a context change)
    this.broadcastConnectionEvent(ConnectionEvent.EnvironmentStale, replacements);
  }

  /**
   * The connection has permanently failed. Before any full set of features: Failed (final). After: Stale,
   * and the last features keep being resolved.
   */
  private connectionFailedPermanently(): void {
    if (this._connectionFailed) return;

    this._connectionFailed = true;
    const replacements = this._replacements;

    const readiness = this.hasReceivedInitialState ? Readyness.Stale : Readyness.Failed;
    if (this.setReadiness(readiness) && !this._catchAndReleaseMode) {
      this.broadcastReadynessState(false);
    }

    // its own event, whatever readiness did (it may already be Stale, during a context change)
    this.broadcastConnectionEvent(ConnectionEvent.ConnectionFailed, replacements);
  }

  private readinessAfterFullSet(): Readyness {
    if (this.readynessState === Readyness.Failed) {
      return Readyness.Failed; // final, for this connection
    }

    // they are already the previous context's, or nothing will bring them up to date again
    return this._contextChanging || this._connectionFailed || this._environmentStale
      ? Readyness.Stale
      : Readyness.Ready;
  }

  /** returns true if readiness changed */
  private setReadiness(readiness: Readyness): boolean {
    if (this.readynessState === readiness) return false;

    this.readynessState = readiness;
    return true;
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

    const broadcast = ++this._readinessBroadcasts;
    this._readinessListeners.forEach((l) => {
      // one of them may have changed it, and then every one has been told, but not that these are the first features
      if (firstState || broadcast === this._readinessBroadcasts) l(this.readynessState, firstState);
    });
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
    // a listener may bring in another update
    while (this._heldBack !== undefined) {
      const features = this._heldBack;
      this._heldBack = undefined;
      this._readyOnceReleased = false;
      this._setFeatures(features);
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

  /** the features held, by key: not the keys only asked for */
  private _held(): Map<string, FeatureState> {
    const held = new Map<string, FeatureState>();
    for (const [key, holder] of this.features) {
      const fs = holder.getFeatureState();
      if (fs) held.set(key, fs);
    }
    return held;
  }

  /** applies an update; returns whether it changed a feature that is still there */
  private _apply(update: FeatureState[], origin: FeatureUpdateOrigin): boolean {
    if (this._heldBack) this._heldBack = updatedFeatures(this._heldBack, update, origin);
    return this._setFeatures(updatedFeatures(this._held(), update, origin));
  }

  /** makes these the features held; returns whether that changed any but those it removed */
  private _setFeatures(features: Map<string, FeatureState>): boolean {
    const changes: Array<[removed: boolean, tellListeners: () => boolean]> = [];

    for (const [key, fs] of features) {
      let holder = this.features.get(key);
      if (holder === undefined) {
        holder = new FeatureStateBaseHolder(this, key);
        this.features.set(key, holder);
      }
      if (holder.getFeatureState() !== fs) changes.push([false, holder.replaceFeatureState(fs)]);
    }
    for (const [key, holder] of this.features) {
      if (holder.exists && !features.has(key)) {
        changes.push([true, holder.replaceFeatureState(undefined)]);
      }
    }

    // once they are all in place, so that a listener reads the whole update, and can make one of its own
    let updated = false;
    for (const [removed, tellListeners] of changes) {
      if (tellListeners() && !removed) updated = true;
    }
    return updated;
  }

  private _holdBack(update: FeatureState[], origin: FeatureUpdateOrigin): void {
    const before = this._heldBack ?? this._held();
    this._heldBack = updatedFeatures(before, update, origin);
    if (ClientFeatureRepository._brings(this._heldBack, before)) this.triggerNewStateAvailable();
  }

  private _hasHeldBack(): boolean {
    return !!this._heldBack && ClientFeatureRepository._brings(this._heldBack, this._held());
  }

  /** whether there is a feature that is new or different; not whether any are gone */
  private static _brings(
    features: ReadonlyMap<string, FeatureState>,
    before: ReadonlyMap<string, FeatureState>,
  ): boolean {
    return [...features].some(([key, fs]) => {
      const was = before.get(key);
      return !was || !isSameFeature(was, fs);
    });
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

  private deleteFeature(deleted: FeatureState) {
    // releasing an update held back for it would bring it back
    const update = this._heldBack && deletedFeature(this._heldBack, deleted);
    if (update) this._heldBack!.delete(update.key);

    const feature = deletedFeature(this._held(), deleted);
    if (feature) this.features.get(feature.key)?.setFeatureState(undefined);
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
