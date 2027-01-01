import type { ClientContext, ContextRecord } from "./client_context";
import type { EvaluatedFeature } from "./evaluated_feature";
import type { FeatureHubRepository } from "./featurehub_repository";
import { type FeatureRolloutStrategy, type FeatureState, SSEResultState } from "./models";
import { Applied } from "./strategy_matcher";

/**
 * How an edge service notifies the repository of what it fetched for one context: see
 * InternalFeatureRepository.receiverForContext. Once the context has changed, everything it is given is ignored.
 */
export interface ContextReceiver {
  /** false once the context has changed, when there is no more use for what is being fetched */
  readonly current: boolean;
  notify(state: SSEResultState, data: unknown, source: string): void;
  markEnvironmentStale(): void;
}

export interface InternalFeatureRepository extends FeatureHubRepository {
  // called when the context of a server-evaluated key changes: the features held are for the old
  // context, so readiness goes from Ready to Stale until the new context's features arrive
  notReady(): void;

  /**
   * Called with the x-featurehub header of a server-evaluated key's new context, so that a store that keeps the
   * features of each context apart can follow it. It never fails.
   */
  contextChanged?(header: string): Promise<void>;

  /**
   * The connection there is now has brought a full set for the current context: neither a store nor a connection it
   * replaced counts
   */
  readonly contextAnswered?: boolean;

  /**
   * For your own edge service, when it is sent the context (a server-evaluated key): take one receiver for each
   * request or connection as you start it, with the header contextChange was given, and notify through it. An answer
   * for a previous context, features and failure alike, is then ignored. Given to notify directly it would be taken for
   * the current context's, which could bring back values from before the change.
   */
  receiverForContext?(header: string): ContextReceiver;

  /**
   * Called before any connection is made. A listener told of something it reports as it is being made can replace it at
   * once: superseded() is called then, and what it reports from there on would undo the newer one's state, so it is
   * ignored (featurehub-protocol.yaml repository.connection_events.superseded). made() is called when it has been made,
   * or cannot be. If it is in use after all, being the same object as the newer one, what it reported counts.
   */
  makingConnection?(): { superseded(): void; made(inUse: boolean): void };

  /**
   * Called before a connection is made in place of a closed one, as it can report to the repository while it is being
   * made. The listeners are told once made() is called, and all is as it was if notMade() is. What the closed one brought and catch-and-release still
   * holds back is dropped, as the new one brings every feature again, and that it stopped for good is forgotten: the
   * features held are Stale until the new one brings its own (featurehub-protocol.yaml transport.replaced_connection).
   */
  replacingConnection?(): { made(): void; notMade(): void };

  /**
   * The source of the shared store that supplies every feature in read-only mode: its full sets replace what is held,
   * whatever the versions (feature-store.yaml read_only.repository.full_sets).
   */
  onlySource?: string | undefined;

  /**
   * Called when the value of a feature that is not held is read. There is no value to record the usage of, but with
   * passive polling only a read asks FeatureHub for features, the first ones included.
   */
  absentFeatureRead?: (() => void) | undefined;

  /**
   * The source says the environment is stale and will send no further updates (a 236 when polling,
   * edge.stale when streaming). Readiness goes from Ready to Stale and stays there.
   */
  markEnvironmentStale(): void;

  /**
   * Close all registered value interceptors.
   */
  close(): void;

  notify(state: SSEResultState, data: unknown, source: string): void;

  used(
    value: EvaluatedFeature,
    attrs: ContextRecord | undefined,
    userKey: string | undefined,
  ): void;

  /**
   * Is there an interception value for this feature
   *
   * @param key - the key of the feature that is being asked for. It might not even exist in the repo.
   * @param featureState - if the key exists in the repo, this is its featureState
   */
  valueInterceptorMatched(
    key: string,
    featureState?: FeatureState,
  ): [boolean, string | boolean | number | undefined];

  /**
   * Applies the strategies for the context. `nowMs` is the time (milliseconds since the epoch) to evaluate
   * at: the current time a DATE or DATETIME attribute uses when the context does not supply it. Without it
   * the clock is read as the strategies are applied.
   */
  apply(
    strategies: Array<FeatureRolloutStrategy>,
    key: string,
    featureValueId: string,
    context: ClientContext,
    nowMs?: number,
  ): Applied;
}
