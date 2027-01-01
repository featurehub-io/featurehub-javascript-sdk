import type { EdgeService } from "./edge_service";
import {
  type CatchReleaseListenerHandler,
  EdgeType,
  type FeatureHubConfig,
  type ReadinessListenerHandle,
} from "./feature_hub_config";
import type { FeatureStateHolder } from "./feature_state";
import type { FeatureValueInterceptor } from "./interceptors";
import type { InternalFeatureRepository } from "./internal_feature_repository";
import type { FeatureState } from "./models";
import type { UsageEvent, UsageEventListener, UsageProvider } from "./usage/usage";

/**
 * featurehub-protocol.yaml repository.readiness:
 * - NotReady: no features are held
 * - Ready: features are held and are current
 * - Stale: features are held and keep being resolved, but may not be current (a context change is in
 *   progress, or the connection has failed or the environment is stale after features were received)
 * - Failed: final - the connection failed before any features were received
 */
export enum Readyness {
  NotReady = "NotReady",
  Ready = "Ready",
  Stale = "Stale",
  Failed = "Failed",
}

/**
 * featurehub-protocol.yaml repository.connection_failed and repository.environment_stale: the source updating
 * the repository has stopped for good. Each is told once, as an event of its own: it is not a readiness
 * change (readiness may already be Stale, during a context change, when it happens).
 * - ConnectionFailed: the connection has permanently failed (a rejected key, say) and will send nothing more
 * - EnvironmentStale: the source says the environment is stale (polling 236, streaming edge.stale) and will
 *   send no further updates
 */
export enum ConnectionEvent {
  ConnectionFailed = "ConnectionFailed",
  EnvironmentStale = "EnvironmentStale",
}

export interface ConnectionEventListener {
  (event: ConnectionEvent): void;
}

/**
 * Makes the connection that brings the features. One of your own gives the repository a source name that does not end
 * in `-store`: that is how a store is recognised, whose features are not taken for FeatureHub's answer.
 */
export type EdgeServiceProvider = (
  repository: InternalFeatureRepository,
  config: FeatureHubConfig,
  edgeType: EdgeType,
  timeout: number,
) => EdgeService;

export interface ReadynessListener {
  (state: Readyness, firstTimeReady: boolean): void;
}

export interface PostLoadNewFeatureStateAvailableListener {
  (repo: InternalFeatureRepository): void;
}

// RawUpdateFeatureListener - The purpose of the RawUpdateFeatureListener is that when feature changes come into the repository
// from our upstream connection - we can update the downstream backup storage so if that goes down and
// we have to refresh our state.
//
// The source parameter is always where the change came from so we can ignore changes from ourself.
export interface RawUpdateFeatureListener {
  // this deletes an individual feature, always use the feature.id if you can
  deleteFeature(feature: FeatureState, source: string): void;

  // returns true if this store is connected and operational
  get connected(): boolean;
  // this replaces all of the features
  processUpdates(features: Array<FeatureState>, source: string): void;
  // this updates an individual feature, always use the feature.id if you can. A feature can change its key.
  processUpdate(features: FeatureState, source: string): void;

  // this asks this listener to close and release any open resources
  close(): void;

  // some config may have changed, check for updates
  configChanged(): void;

  // the context of a server-evaluated key is now the one with this x-featurehub header: the features from here on are
  // evaluated for it. Also called as the listener is registered, if there is a context by then
  contextChanged?(header: string): Promise<void> | void;
}

export interface FeatureHubRepository {
  // determines if the repository is ready
  readyness: Readyness;
  catchAndReleaseMode: boolean;

  // returns undefined if the feature does not exist
  hasFeature(key: string): undefined | FeatureStateHolder;

  // allows one to override the usage provider for this repository. Replace the global defaultUsageProvider
  // if you want it everywhere regardless.
  set usageProvider(provider: UsageProvider);
  get usageProvider(): UsageProvider;

  // synonym for getFeatureState
  feature(key: string): FeatureStateHolder;

  // deprecated
  getFeatureState(key: string): FeatureStateHolder;

  // release changes
  release(disableCatchAndRelease?: boolean): Promise<void>;

  // primary used to pass down the line in headers
  simpleFeatures(): Map<string, string | undefined>;

  // allow getting of known keys
  get featureKeys(): Array<string>;

  // only those keys that have come from the the server not ones used in anticipation of
  // state
  get serverProvidedFeatureKeys(): Array<string>;

  getFlag(key: string): boolean | undefined;

  getString(key: string): string | undefined;

  getJson(key: string): string | undefined;

  getNumber(key: string): number | undefined;

  isSet(key: string): boolean;

  /**
   * Allows a feature to call out and determine if there is a contextual override for this feature before
   * returning it. Can be used for example to load values off disk instead of elsewhere.
   *
   * @param interceptor
   */
  addValueInterceptor(interceptor: FeatureValueInterceptor): void;

  /**
   * @deprecated - since version 1.1.6 - use addReadinessListener
   * @param listener
   */
  addReadynessListener(listener: ReadynessListener): number;

  /**
   * Adds a listener and returns a new handle to allow us to remove the listener. This will always trigger the
   * registered listener with the current state unless ignoreNotReadyOnRegister is set to true.
   *
   * @param listener - the listener to trigger when readiness changes
   * @param ignoreNotReadyOnRegister - if true and the readyness state is NotReady, will not fire. You would use this
   * if you register your readiness listener before initialising the repository so you don't get an immediate NotReady
   * trigger.
   */
  addReadinessListener(
    listener: ReadynessListener,
    ignoreNotReadyOnRegister?: boolean,
  ): ReadinessListenerHandle;

  /**
   * Removes an identified readiness listener or does nothing if it doesn't exist.
   *
   * @param listener
   */
  removeReadinessListener(listener: ReadynessListener | ReadinessListenerHandle): void;

  /** the connection updating the repository has permanently failed and will send nothing more */
  get connectionFailed(): boolean;

  /** the source has said the environment is stale and will send nothing more */
  get environmentStale(): boolean;

  /**
   * Adds a listener for the connection stopping for good (ConnectionEvent), and returns a handle to remove it.
   * An event that has already happened is told to the listener at once, so a listener added late misses
   * nothing.
   */
  addConnectionEventListener(listener: ConnectionEventListener): ReadinessListenerHandle;

  /** Removes a connection event listener, or does nothing if it is not registered. */
  removeConnectionEventListener(listener: ConnectionEventListener | ReadinessListenerHandle): void;

  /**
   * Used by catch/release to indicate that new updates are available to release into the repository. You would generally
   * attach a single handler to this to update your UI recommending a refresh in a single page application.
   *
   * @param listener
   */
  addPostLoadNewFeatureStateAvailableListener(
    listener: PostLoadNewFeatureStateAvailableListener,
  ): CatchReleaseListenerHandler;

  /**
   * Remove the catch/release handler.
   * @param listener
   */
  removePostLoadNewFeatureStateAvailableListener(
    listener: PostLoadNewFeatureStateAvailableListener | CatchReleaseListenerHandler,
  ): void;

  // this will ensure that as features get evaluated, your listener will get updates
  registerUsageStream(listener: UsageEventListener): number;

  removeUsageStream(handler: number): void;

  recordUsageEvent(event: UsageEvent): void;

  registerRawUpdateFeatureListener(listener: RawUpdateFeatureListener): number;

  removeRawUpdateFeatureListener(handler: number): void;
}
