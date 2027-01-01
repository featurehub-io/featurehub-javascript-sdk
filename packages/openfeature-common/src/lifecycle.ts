import {
  ErrorCode,
  type EvaluationContext,
  type Logger,
  ProviderFatalError,
  type ResolutionDetails,
  type TrackingEventDetails,
} from "@openfeature/core";
import type {
  ClientContext,
  EdgeService,
  FeatureHubConfig,
  FeatureState,
  InternalFeatureRepository,
} from "featurehub-javascript-core-sdk";
import {
  ClientEvalFeatureContext,
  deletedFeature,
  EdgeType,
  isSameFeature,
  isStoreSource,
  Readyness,
  ServerEvalFeatureContext,
  updatedFeatures,
} from "featurehub-javascript-core-sdk";

import {
  AnotherUserError,
  ContextNotReadyError,
  contextSignature,
  contextUser,
  InvalidContextError,
  isClientEvaluatedKey,
  toContextRecord,
} from "./context-mapper";
import {
  contextNotReadyResolution,
  type FeatureEvaluation,
  type FeatureKind,
  generalErrorResolution,
  invalidContextResolution,
  notReadyResolution,
  resolveFromEvaluation,
} from "./resolution";

// both platforms have it, but this package's tsconfig has neither the DOM nor the node types
declare const setTimeout: (callback: () => void, ms: number) => unknown;
declare const clearTimeout: (timer: unknown) => void;
declare const setInterval: (callback: () => void, ms: number) => unknown;
declare const clearInterval: (timer: unknown) => void;

const ASK_AGAIN_MS = 1000;
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** How the provider keeps its local repository up to date. */
export type Transport = "streaming" | "polling" | "passive";

/** The transport-related slice of the provider options. */
export interface TransportSelection {
  /** Poll Edge every N milliseconds (REST active). Implies `transport: "polling"`. */
  pollIntervalMs?: number;
  /** Only contact Edge when a resolution happens after this many milliseconds (REST passive). Implies `transport: "passive"`. */
  cacheTimeToLiveMs?: number;
  /** Explicit transport; overrides the platform default but not the two options above. */
  transport?: Transport;
}

export interface BaseProviderOptions<TOptions> extends TransportSelection {
  /** Base URL of FeatureHub Edge, e.g. `https://edge.featurehub.io`. */
  host?: string;
  /** A FeatureHub SDK API key (see the provider docs for eval-mode guidance). */
  apiKey?: string;
  /** How long `initialize` waits for readiness. Default 10s. */
  waitForReadyMs?: number;
  /**
   * Build the FeatureHub config yourself, to attach value interceptors, feature stores and usage plugins. It
   * is given the options with `host` and `apiKey` as the provider resolved them. With neither, the config's
   * features come from its stores alone, and are evaluated locally.
   */
  configFactory?: (options: TOptions) => FeatureHubConfig;
}

/** The connection a provider was given, in code or (server-side) from the environment. */
export interface ProviderConnection {
  host?: string | undefined;
  apiKey?: string | undefined;
  /** the features come from a shared store alone: no host is needed or used (feature-store.yaml read_only) */
  readOnly?: boolean | undefined;
}

// tracking needs a context of its own, and fetches nothing
const noEdge: EdgeService = {
  contextChange: () => Promise.resolve(),
  clientEvaluated: () => true,
  requiresReplacementOnHeaderChange: () => false,
  close: () => {},
  poll: () => Promise.resolve(),
};

const given = (value: string | undefined): string | undefined =>
  value !== undefined && value.trim().length > 0 ? value.trim() : undefined;

/**
 * The minimal shape of an OpenFeature event emitter. Each SDK types its
 * emitter with its own event enum, whose string values are identical across
 * the server and web SDKs, so the shared base stays SDK-agnostic.
 */
export interface ProviderEventSink {
  emit(
    event: string,
    details?: { message?: string; flagsChanged?: string[]; errorCode?: ErrorCode },
  ): void;
}

const PROVIDER_READY = "PROVIDER_READY";
const PROVIDER_ERROR = "PROVIDER_ERROR";
const PROVIDER_CONFIGURATION_CHANGED = "PROVIDER_CONFIGURATION_CHANGED";
const PROVIDER_STALE = "PROVIDER_STALE";

/**
 * Applies the transport selected by the provider options. Explicit
 * `pollIntervalMs` / `cacheTimeToLiveMs` win over `transport`, which in turn
 * wins over the platform default. With none of them and no platform default,
 * the config keeps its own mode (the node SDK's comes from the environment).
 */
export function applyTransport(
  cfg: FeatureHubConfig,
  options: TransportSelection,
  defaultTransport: Transport | undefined,
): void {
  if (options.cacheTimeToLiveMs !== undefined) {
    cfg.restPassive(options.cacheTimeToLiveMs);
    return;
  }
  if (options.pollIntervalMs !== undefined) {
    cfg.restActive(options.pollIntervalMs);
    return;
  }

  const transport = options.transport ?? defaultTransport;
  if (transport === undefined) {
    return;
  }

  switch (transport) {
    case "passive":
      cfg.restPassive();
      break;
    case "polling":
      cfg.restActive();
      break;
    default:
      cfg.streaming();
  }
}

/**
 * Shared provider lifecycle: config creation, event wiring (with change
 * detection), transport selection, readiness and teardown, plus the resolution
 * error mapping. Subclasses contribute only what is genuinely platform
 * specific: the event emitter, the config constructor, the default transport,
 * and their resolve methods.
 */
export abstract class FeatureHubProviderCore<TOptions extends BaseProviderOptions<TOptions>> {
  protected readonly options: TOptions;
  /** Edge's URL and the API key, as given in code or found in the environment; neither for stores only */
  protected readonly host: string | undefined;
  protected readonly apiKey: string | undefined;
  protected readonly clientEval: boolean;
  protected readonly waitForReadyMs: number;
  private readonly readOnly: boolean;

  protected config?: FeatureHubConfig;
  /** a config that was not started, as its user is another than the context's: it waits for its own */
  private unstarted?: FeatureHubConfig | undefined;
  /**
   * Features are held and resolve: readiness is Ready, or Stale (a context change in progress, or a
   * connection that stopped for good after delivering features; featurehub-protocol.yaml repository.readiness).
   */
  protected ready = false;

  /**
   * Server-evaluated keys have exactly one active context (featurehub-protocol.yaml
   * providers.context_change.single_context): Edge evaluates the features for it, and the repository holds one
   * context's features at a time. This is it, held for the provider's lifetime, which also keeps the SDK's
   * reference count at 1.
   */
  protected sharedContext: ClientContext | undefined;
  /** the active context: the one FeatureHub was last asked for */
  protected activeSignature: string | undefined;
  /** the context whose features are held; not the active one while a context change is in progress */
  protected heldSignature: string | undefined;
  /** Server-evaluated keys: the one user the provider is for, once a context has said who it is */
  protected user: { key: string | undefined } | undefined;
  /** when the active context became active */
  protected contextChangedAt = 0;
  /** the active context's features did not arrive in time, and OpenFeature has been told that the change is over */
  protected contextTimedOut = false;
  /** the application's context is one FeatureHub cannot represent, which is an error until it gives another */
  protected contextInvalid = false;
  /** FeatureHub has sent a full set for the context: a store's features may be out of date from then on */
  protected sourceAnswered = false;

  protected started = false;
  /** the connection there is has stopped for good (connection failed, or environment stale); another may replace it */
  protected get stopped(): boolean {
    return this.config?.connectionFailed === true || this.config?.environmentStale === true;
  }

  private staleEmitted = false;
  /** it has said that its rejected connection was replaced, and not yet that it is READY */
  private recovering = false;
  private lastReadiness: Readyness = Readyness.NotReady;
  /** key → the feature last seen, so polls that change nothing stay silent. */
  private seenFeatures = new Map<string, FeatureState>();
  /** the context those features are for */
  private seenSignature: string | undefined;
  private seenPayload = false;

  /**
   * featurehub-protocol.yaml providers.source_selection and validation_errors: a connection needs both a host
   * and an API key; with neither, a `configFactory` can supply a config whose features come from stores alone.
   */
  protected constructor(
    providerName: string,
    options: TOptions,
    connection: ProviderConnection = options ?? {},
  ) {
    if (!options) {
      throw new Error(`${providerName} requires its options.`);
    }
    this.readOnly = connection.readOnly === true;
    const host = this.readOnly ? undefined : given(connection.host);
    const apiKey = given(connection.apiKey);

    if (this.readOnly) {
      if (apiKey === undefined || !isClientEvaluatedKey(apiKey)) {
        throw new Error(
          `${providerName} requires a client-evaluated \`apiKey\` (one containing a *) in read-only mode.`,
        );
      }
      if (!options.configFactory) {
        throw new Error(
          `${providerName} requires a \`configFactory\` in read-only mode, to add the shared store its features come from.`,
        );
      }
    } else if (host === undefined && apiKey === undefined) {
      if (!options.configFactory) {
        throw new Error(
          `${providerName} requires \`host\` and \`apiKey\`, or a \`configFactory\` whose config gets its features from stores.`,
        );
      }
    } else if (host === undefined || apiKey === undefined) {
      throw new Error(`${providerName} requires both \`host\` and \`apiKey\`: only one was given.`);
    }

    this.options = options;
    this.host = host;
    this.apiKey = apiKey;
    // with no API key the features come from stores, and are evaluated locally
    // (featurehub-protocol.yaml providers.local_evaluation_rule)
    this.clientEval = apiKey === undefined || isClientEvaluatedKey(apiKey);
    this.waitForReadyMs = options.waitForReadyMs ?? 10_000;
  }

  /** This platform's OpenFeature event emitter. */
  protected abstract get eventSink(): ProviderEventSink;

  /** Create the config from this platform's FeatureHub SDK. */
  protected abstract createConfig(): FeatureHubConfig;

  /** Transport used when the options do not select one; undefined keeps the config's own mode. */
  protected abstract get defaultTransport(): Transport | undefined;

  private newConfig(): FeatureHubConfig {
    const cfg = this.options.configFactory
      ? this.options.configFactory({ ...this.options, host: this.host, apiKey: this.apiKey })
      : this.createConfig();
    if (this.readOnly && cfg.isReadOnly !== true) {
      cfg.forceClose();
      throw new Error(
        "The `configFactory` must return a read-only config (EdgeFeatureHubConfig.readOnly) in read-only mode.",
      );
    }
    return cfg;
  }

  /**
   * Server-evaluated keys: the context that the application has already built the config's connection for, which says
   * who its one user is (featurehub-protocol.yaml one_user_enforced.known_before_initialisation). Undefined if none.
   * @throws AnotherUserError if the provider is another user's
   */
  protected knownContext(): EvaluationContext | undefined {
    const cfg = (this.unstarted ??= this.newConfig());
    const known = cfg.builtContext as EvaluationContext | undefined; // undefined from SDK versions without it
    if (known) this.usableSignature(known);
    return known;
  }

  /** Creates the config, wires its listeners, applies the transport and starts the connection. */
  protected startConfig(): FeatureHubConfig {
    const cfg = this.unstarted ?? this.newConfig();
    this.unstarted = undefined;
    this.config = cfg;

    if (this.apiKey === undefined) {
      // stores only: evaluated locally, each resolution with its own context
      cfg.isClientEvaluated = true;
    }

    cfg.addReadinessListener((readiness) => this.onReadiness(readiness));
    // a connection that stops for good is told by its own event, as readiness may already be Stale (during
    // a context change) when it happens; optional, for configs from SDK versions without it
    cfg.addConnectionEventListener?.(() => this.onConnectionStopped());

    cfg.registerRawUpdateFeatureListener({
      get connected(): boolean {
        return cfg.initialized;
      },
      processUpdate: (feature, source) =>
        this.emitChanged(this.noteFeatures([feature], false, source)),
      processUpdates: (features, source) => {
        const changed = this.noteFeatures(features, true, source);
        if (this.contextTimedOut && this.heldSignature === this.activeSignature) {
          // the application has shown defaults, and nothing else tells it to read the flags again: the versions may
          // be the previous context's (featurehub-protocol.yaml providers.events)
          this.contextTimedOut = false;
          this.emitChanged([...new Set([...this.seenFeatures.keys(), ...changed])]);
        } else {
          this.emitChanged(changed);
        }
      },
      deleteFeature: (feature) => {
        // the feature with that id: another may have been made with the key since
        if (this.awaitsContext()) return;
        const deleted = feature && deletedFeature(this.seenFeatures, feature);
        if (deleted) {
          this.seenFeatures.delete(deleted.key);
          this.emitChanged([deleted.key]);
        }
      },
      close: () => {
        /* lifecycle handled in onClose */
      },
      configChanged: () => {
        /* individual features emit above */
      },
    });

    if (!this.readOnly) {
      applyTransport(cfg, this.options, this.defaultTransport);
    }
    if (!this.clientEval && cfg.prepareConnection) {
      // the context change that follows makes the first request
      // (featurehub-protocol.yaml providers.initialisation.first_request)
      cfg.prepareConnection();
    } else {
      cfg.init();
    }
    return cfg;
  }

  /**
   * Waits for the repository to become ready, then allows lifecycle events through
   * (featurehub-protocol.yaml providers.events):
   * - Failed (the connection was rejected before any features): initialisation fails, PROVIDER_FATAL
   * - Stale with features, because the connection stopped for good with the first response: initialisation
   *   succeeds and STALE follows READY
   * - anything else not Ready in time: initialisation fails
   */
  protected async awaitReady(
    cfg: FeatureHubConfig,
    waitMs: number = this.waitForReadyMs,
  ): Promise<void> {
    const waitUntil = Date.now() + waitMs;
    // with an interval of 0 nothing asks again (featurehub-protocol.yaml polling_transport.interval.zero_polls_once)
    const readiness = this.requestFailed
      ? cfg.readiness
      : await this.waitAskingAgain(cfg, waitMs, true);
    const stopped = cfg.connectionFailed === true || cfg.environmentStale === true;

    if (readiness === Readyness.Failed) {
      // nothing will make it ready: stop the connection rather than retry it for good
      await this.onClose();
      throw new ProviderFatalError(
        "FeatureHub rejected the connection before sending any features (readiness: Failed).",
      );
    }
    if (readiness !== Readyness.Ready && !(readiness === Readyness.Stale && stopped)) {
      // the connection keeps trying: when the features arrive, READY takes OpenFeature out of ERROR
      this.started = true;
      throw new Error(
        cfg.pollsOnce && Date.now() < waitUntil
          ? `FeatureHub's only request, with a polling interval of 0, failed (readiness: ${readiness}).`
          : `FeatureHub did not become ready within ${this.waitForReadyMs}ms (readiness: ${readiness}).`,
      );
    }
    this.ready = true;
    // the OpenFeature SDK emits PROVIDER_READY itself when initialize resolves,
    // so the listener only emits (re)transitions from here on
    this.started = true;

    if (stopped) {
      // after the SDK's own READY, which it emits once initialize has resolved
      this.emitStaleLater(cfg, false);
    }
  }

  /**
   * The signature of a context the provider can use. With a server-evaluated key the first says who the user is.
   * @throws InvalidContextError if FeatureHub cannot represent it, or it is another user's
   */
  protected usableSignature(context: EvaluationContext | undefined): string {
    const signature = contextSignature(context);
    if (!this.clientEval) {
      const key = contextUser(context);
      this.user ??= { key };
      if (this.user.key !== key) throw new AnotherUserError();
    }
    return signature;
  }

  /** it has started, and has features */
  protected get running(): boolean {
    return this.config !== undefined && this.started && this.ready;
  }

  /** it is closed, or has not been able to start again, and is still for the user it had */
  protected get closedWithUser(): boolean {
    return !this.config && this.user !== undefined;
  }

  /** the context it started with had no user, which is not to say an anonymous one: the next says who it is */
  protected noUserYet(): void {
    this.user = undefined;
    // optional, for configs from SDK versions without it
    (this.sharedContext as { noUserYet?: () => void } | undefined)?.noUserYet?.();
  }

  /**
   * Makes a context the active one, and asks FeatureHub for its features. Until they arrive the previous
   * context's are held. The promise may only settle once they have arrived, or not at all: bound it.
   */
  protected changeContext(
    cfg: FeatureHubConfig,
    context: EvaluationContext | undefined,
  ): Promise<unknown> {
    this.activeSignature = contextSignature(context);
    this.contextChangedAt = Date.now();
    this.contextTimedOut = false;

    return this.describeContext(cfg, context).build();
  }

  /** Gives the one context these attributes, without asking FeatureHub: the next connection's first request has them */
  protected describeContext(
    cfg: FeatureHubConfig,
    context: EvaluationContext | undefined,
  ): ClientContext {
    const record = toContextRecord(context); // it throws for one that cannot be used
    const ctx = (this.sharedContext ??= cfg.context({}));
    // the SDK's attributes setter merges into the attributes there are, and clear() leaves the user key
    ctx.userKey(undefined);
    ctx.clear();
    ctx.attributes = record;
    return ctx;
  }

  /**
   * Waits until the active context's features are held, the source stops for good, or the deadline.
   * @throws ContextNotReadyError if they are not held by then
   */
  protected async awaitActiveContext(cfg: FeatureHubConfig, deadline: number): Promise<void> {
    const signature = this.activeSignature;

    if (this.heldSignature !== signature && !this.stopped) {
      const readiness = await this.waitAskingAgain(cfg, Math.max(0, deadline - Date.now()));
      if (readiness === Readyness.Ready && this.activeSignature === signature) {
        this.heldSignature = signature;
      }
    }

    if (this.config !== cfg || this.heldSignature !== signature) {
      throw this.contextNotReady();
    }
  }

  /**
   * Waits until the features are there. With passive polling only a read asks FeatureHub again, and none may come while
   * this waits (featurehub-protocol.yaml polling_transport.passive_polling.awaiting_features).
   */
  private async waitAskingAgain(
    cfg: FeatureHubConfig,
    waitMs: number,
    endIfOnlyRequestFails = false,
  ): Promise<Readyness> {
    // the connection decides whether an interval has passed, and FeatureHub can change how long that is
    const ask = () => {
      if (this.config === cfg && !this.stopped) this.refreshIfStale(cfg);
    };
    if (cfg.edgeType !== EdgeType.REST_PASSIVE || cfg.pollsOnce) {
      return cfg.waitForReady(waitMs, endIfOnlyRequestFails);
    }
    ask();
    const timer = setInterval(ask, ASK_AGAIN_MS);
    try {
      return await cfg.waitForReady(waitMs);
    } finally {
      clearInterval(timer);
    }
  }

  protected contextNotReady(): ContextNotReadyError {
    return this.stopped
      ? new ContextNotReadyError(
          "FeatureHub has stopped sending features, so none can be fetched for this evaluation context.",
        )
      : new ContextNotReadyError();
  }

  /**
   * Passive polling only asks FeatureHub again when a feature is evaluated, and none is while a context's
   * features are awaited, so a context change whose request failed would otherwise never recover.
   */
  protected refreshIfStale(cfg: FeatureHubConfig): void {
    if (cfg.edgeType !== EdgeType.REST_PASSIVE) {
      return;
    }
    // evaluated locally there is no shared context, but every context has the config's one connection
    const context = this.sharedContext ?? cfg.context({});
    const edge = (context as { edgeService?: () => EdgeService | undefined }).edgeService?.();
    // it makes no request until the interval has passed; a failure is retried after the next one
    edge?.poll(true)?.catch(() => {});
  }

  /**
   * With passive polling only a read asks FeatureHub again, so one with no features held has to, or a failed first
   * request would be the last (featurehub-protocol.yaml providers.initialisation.after_a_timeout).
   */
  private refreshUntilReady(): void {
    if (this.config && this.started && !this.stopped) {
      this.refreshIfStale(this.config);
    }
  }

  /** the only request there will be for the active context's features has failed (a polling interval of 0) */
  protected requestFailed = false;
  /** ends with the last change of context, or its deadline */
  protected contextRequest: Promise<void> = Promise.resolve();

  /** Changes the context, waiting until the deadline at most, and notes whether its only request failed */
  protected changeContextBy(
    deadline: number,
    cfg: FeatureHubConfig,
    changed: Promise<unknown>,
  ): Promise<void> {
    this.contextRequest = this.contextChangedBy(deadline, cfg, changed);
    return this.contextRequest;
  }

  private async contextChangedBy(
    deadline: number,
    cfg: FeatureHubConfig,
    changed: Promise<unknown>,
  ): Promise<void> {
    this.requestFailed = false;
    const asked = Date.now();
    let answered = false;
    await this.within(
      deadline,
      changed.then(() => (answered = true)),
    );
    // build() also ends if the answer takes too long, but then it may still come
    this.requestFailed =
      answered &&
      this.config === cfg &&
      cfg.pollsOnce === true &&
      cfg.readiness !== Readyness.Ready &&
      Date.now() - asked < ServerEvalFeatureContext.featuresTimeoutMs;
  }

  /** Waits for the work, or until the deadline, whichever is first; the readiness check that follows decides. */
  protected async within(deadline: number, work: Promise<unknown>): Promise<void> {
    let timer: unknown;
    try {
      await Promise.race([
        work,
        new Promise<void>((resolve) => {
          // a longer timer, such as one with no limit, would end at once
          timer = setTimeout(
            resolve,
            Math.min(LONGEST_TIMER_MS, Math.max(0, deadline - Date.now())),
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * OpenFeature tracking: records a FeatureHub named usage event (ClientContext.recordNamedUsage) with the
   * evaluation context and the event's details, for the registered usage plugins (Segment, say). It needs a
   * usage plugin to go anywhere, and never fails the caller: an unusable context records nothing.
   */
  track(
    trackingEventName: string,
    context?: EvaluationContext,
    trackingEventDetails?: TrackingEventDetails,
  ): void {
    const cfg = this.config;
    if (!cfg) {
      return;
    }

    try {
      // a context of its own: a server-evaluated key's shared context must not take this one's attributes
      // (the config's repository is always the SDK's own, which is internal)
      const repository = cfg.repository() as InternalFeatureRepository;
      const ctx = new ClientEvalFeatureContext(repository, noEdge);
      ctx.attributes = toContextRecord(context);
      ctx.recordNamedUsage(
        trackingEventName,
        trackingEventDetails ? { ...trackingEventDetails } : undefined,
      );
    } catch {
      // an InvalidContextError, or a usage plugin failing: tracking never breaks the application
    }
  }

  async onClose(): Promise<void> {
    // a provider initialised again starts afresh, with the new config's readiness and features
    this.ready = false;
    this.started = false;
    this.staleEmitted = false;
    this.recovering = false;
    this.lastReadiness = Readyness.NotReady;
    this.seenFeatures.clear();
    this.seenSignature = undefined;
    this.seenPayload = false;
    this.sharedContext = undefined;
    this.activeSignature = undefined;
    this.heldSignature = undefined;
    // not the user: a provider with a server-evaluated key is for the same one if it is initialised again
    // (featurehub-protocol.yaml one_user_enforced.afterwards)
    this.contextTimedOut = false;
    this.contextInvalid = false;
    this.sourceAnswered = false;
    const cfg = this.config ?? this.unstarted;
    this.config = undefined;
    this.unstarted = undefined;
    try {
      // forceClose tears down the edge, repository and usage adapter regardless
      // of any reference counting on a shared server-eval context
      cfg?.forceClose();
    } catch {
      // already closed
    }
  }

  /** Synchronous resolution helper (web providers). */
  protected resolveSync(
    flagKey: string,
    kind: FeatureKind,
    defaultValue: unknown,
    logger: Logger | undefined,
    take: () => FeatureEvaluation,
  ): ResolutionDetails<unknown> {
    if (!this.ready || !this.config) {
      this.refreshUntilReady();
      return notReadyResolution(defaultValue);
    }
    try {
      return resolveFromEvaluation(flagKey, kind, defaultValue, take());
    } catch (err) {
      return this.failedResolution(flagKey, defaultValue, err, logger);
    }
  }

  /**
   * Asynchronous resolution helper (node providers).
   *
   * @param beforeFeatures - the flag can be taken though no features have come yet, as it waits for them
   */
  protected async resolveAsync(
    flagKey: string,
    kind: FeatureKind,
    defaultValue: unknown,
    logger: Logger | undefined,
    take: () => FeatureEvaluation | Promise<FeatureEvaluation>,
    beforeFeatures = false,
  ): Promise<ResolutionDetails<unknown>> {
    if ((!this.ready && !beforeFeatures) || !this.config) {
      this.refreshUntilReady();
      return notReadyResolution(defaultValue);
    }
    try {
      return resolveFromEvaluation(flagKey, kind, defaultValue, await take());
    } catch (err) {
      return this.failedResolution(flagKey, defaultValue, err, logger);
    }
  }

  private failedResolution(
    flagKey: string,
    defaultValue: unknown,
    err: unknown,
    logger: Logger | undefined,
  ): ResolutionDetails<unknown> {
    if (err instanceof InvalidContextError) {
      return invalidContextResolution(defaultValue, err);
    }
    if (err instanceof ContextNotReadyError) {
      return contextNotReadyResolution(defaultValue, err);
    }
    logger?.error(`FeatureHub evaluation of '${flagKey}' failed`, err);
    return generalErrorResolution(defaultValue, err);
  }

  private onReadiness(readiness: Readyness): void {
    // with catch-and-release on, readiness listeners are not told of the Stale before this Ready
    const recovered = readiness === Readyness.Ready && this.staleEmitted;
    if (readiness === this.lastReadiness && !recovered) {
      return;
    }
    const wasReady = this.ready;
    const wasRejected = this.lastReadiness === Readyness.Failed;
    this.lastReadiness = readiness;

    switch (readiness) {
      case Readyness.Ready:
        this.ready = true;
        // a full set, which is the active context's: the SDK discards one for an earlier context
        this.heldSignature = this.activeSignature;
        // a recovery from no features; not the end of a context change (Stale -> Ready), which kept resolving
        // or from a connection that had stopped for good, now that another has brought features
        if (
          this.started &&
          (!wasReady || this.staleEmitted || this.recovering) &&
          !this.contextInvalid
        ) {
          this.eventSink.emit(PROVIDER_READY, { message: "FeatureHub repository is ready" });
        }
        this.staleEmitted = false;
        this.recovering = false;
        break;
      case Readyness.Stale:
        // the features are still held and resolved: a context change in progress (no event), or a connection
        // that stopped for good (STALE, from its own event)
        this.ready = wasReady || this.started;
        if (wasRejected) this.reportReplaced(); // a store has brought features
        break;
      case Readyness.Failed:
        this.ready = false;
        if (this.started) {
          this.eventSink.emit(PROVIDER_ERROR, {
            message: "FeatureHub rejected the connection before sending any features",
            errorCode: ErrorCode.PROVIDER_FATAL,
          });
        }
        break;
      default:
        // NotReady: the features were cleared, or a new connection has replaced a rejected one
        this.ready = false;
        if (wasRejected) this.reportReplaced();
    }
  }

  /**
   * No longer fatal: OpenFeature gives a fatal provider no reads, and with passive polling only a read asks FeatureHub
   * again if the new connection's first request fails.
   */
  private reportReplaced(): void {
    if (!this.started) return;
    this.recovering = true;
    this.eventSink.emit(PROVIDER_ERROR, {
      message: "The connection FeatureHub rejected has been replaced: waiting for features",
      errorCode: ErrorCode.GENERAL,
    });
  }

  private onConnectionStopped(): void {
    if (this.started) {
      this.emitStale();
    }
  }

  /**
   * STALE again, once a context change is over: OpenFeature reports a provider READY after one, though the connection
   * has stopped for good (featurehub-protocol.yaml providers.events).
   */
  protected repeatStale(): void {
    if (!this.stopped || !this.started) {
      return;
    }
    // after OpenFeature's own event, which it emits once the change has settled
    this.emitStaleLater(this.config, true);
  }

  /** the provider may have been closed by then, and initialised again with a config that has not stopped */
  private emitStaleLater(cfg: FeatureHubConfig | undefined, again: boolean): void {
    setTimeout(() => {
      if (this.config !== cfg || !this.stopped) return;
      if (again) this.staleEmitted = false;
      this.emitStale();
    }, 0);
  }

  /** STALE once, after READY, while features are held; resolutions continue from the last features. */
  private emitStale(): void {
    // an invalid context is an error until a valid one is given, which repeats it
    if (this.staleEmitted || !this.ready || !this.config || this.contextInvalid) {
      return;
    }
    this.staleEmitted = true;
    this.eventSink.emit(PROVIDER_STALE, {
      message: "FeatureHub will send no more updates: resolving from the last features",
    });
  }

  /**
   * Records the features of a payload and returns the keys of those that actually changed
   * (featurehub-protocol.yaml providers.events). The first payload after construction is a baseline: the
   * repository replays the full feature set on every poll (and on every SSE reconnect), so without this
   * comparison ConfigurationChanged would fire on every poll even when nothing changed. A full set also removes
   * every feature it does not hold, which is a change too.
   */
  private noteFeatures(
    features: Array<FeatureState | undefined>,
    fullSet: boolean,
    source = "",
  ): string[] {
    if (!fullSet && this.awaitsContext()) return [];

    const baseline = !this.seenPayload;
    const fromStore = isStoreSource(source);
    // another context's values are expected to differ, and the context change itself tells the application
    const sameContext = this.seenSignature === this.heldSignature;
    if (fullSet && !sameContext) this.sourceAnswered = false;

    const seen = this.seenFeatures;
    // what the repository made of it, by the same rule
    this.seenFeatures = updatedFeatures(
      seen,
      features.filter((f) => f?.key).map((f) => f!),
      {
        fullSet,
        fromStore,
        replacesAll: fullSet && (this.readOnly || !sameContext),
        sourceHasAnswered: this.sourceAnswered,
      },
    );
    if (fullSet) {
      this.seenSignature = this.heldSignature;
      if (!fromStore) this.sourceAnswered = true;
    }
    this.seenPayload = true;
    if (baseline) return [];

    // a renamed feature changes both its keys
    const changed = [...seen.keys()].filter((key) => !this.seenFeatures.has(key));
    for (const [key, feature] of this.seenFeatures) {
      const was = seen.get(key);
      if (
        !was ||
        was.version !== feature.version ||
        (sameContext && !isSameFeature(was, feature))
      ) {
        changed.push(key);
      }
    }
    return changed;
  }

  /** the features held are the previous context's, which a single update does not change */
  private awaitsContext(): boolean {
    return this.heldSignature !== undefined && this.heldSignature !== this.activeSignature;
  }

  private emitChanged(keys: string[]): void {
    if (!this.started || keys.length === 0 || this.contextInvalid) {
      return;
    }
    this.eventSink.emit(PROVIDER_CONFIGURATION_CHANGED, { flagsChanged: keys });
  }
}
