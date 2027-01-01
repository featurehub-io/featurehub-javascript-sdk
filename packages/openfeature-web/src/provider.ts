import type {
  EvaluationContext,
  JsonValue,
  Logger,
  Provider,
  ProviderMetadata,
  ResolutionDetails,
} from "@openfeature/web-sdk";
import { ErrorCode, OpenFeatureEventEmitter, ProviderFatalError } from "@openfeature/web-sdk";
import type {
  ClientContext,
  FeatureHubConfig,
  InternalFeatureRepository,
} from "featurehub-javascript-client-sdk";
import { EdgeFeatureHubConfig, Readyness } from "featurehub-javascript-client-sdk";
import {
  asStale,
  type BaseProviderOptions,
  captureFeature,
  ContextNotReadyError,
  contextSignature,
  FeatureHubProviderCore,
  InvalidContextError,
  invalidContextResolution,
  type ProviderEventSink,
  toContextRecord,
  type Transport,
} from "featurehub-openfeature-common";

export interface FeatureHubWebProviderOptions
  extends BaseProviderOptions<FeatureHubWebProviderOptions> {
  /** Base URL of FeatureHub Edge, e.g. `https://edge.featurehub.io`. */
  host?: string;
  /**
   * A FeatureHub API key. Its kind decides where features are evaluated:
   *
   * - **server-evaluated keys** (recommended in a browser): FeatureHub
   *   evaluates the features for the application's one context, and the rollout
   *   strategies never reach the browser. Changing the context fetches the
   *   features again: await `OpenFeature.setContext` before resolving for it.
   *   It is for one user: another `targetingKey` (signing in or out included)
   *   is `INVALID_CONTEXT`, and needs a new provider.
   * - **client-evaluated keys** (contain a `*`): every rollout strategy is
   *   delivered to the browser, and evaluated there.
   *
   * With no host and no key, a `configFactory` can supply a config whose features come from stores.
   */
  apiKey?: string;
  /** How long `initialize`, and a context change with a server-evaluated key, wait for the features. Default 10s. */
  waitForReadyMs?: number;
  /**
   * Build the FeatureHub config yourself, to attach value interceptors, feature stores and usage plugins.
   */
  configFactory?: (options: FeatureHubWebProviderOptions) => FeatureHubConfig;
}

/**
 * Official OpenFeature provider for FeatureHub (Web/browser).
 *
 * The provider holds no evaluation logic of its own: it drives a
 * [FeatureHubConfig]{@link FeatureHubConfig}, which keeps the features in a
 * local repository, and every OpenFeature resolution is answered from it,
 * synchronously — never with a per-flag network call.
 *
 * Because this runs in a browser, the default transport is REST passive: Edge
 * is only contacted when a resolution happens after the cached bundle has
 * expired, which avoids a long-lived SSE connection (or constant polling) per
 * tab. Set `transport: "streaming"` or `pollIntervalMs` to opt in to those.
 */
export class FeatureHubWebProvider
  extends FeatureHubProviderCore<FeatureHubWebProviderOptions>
  implements Provider
{
  public readonly metadata: ProviderMetadata = { name: "featurehub" };
  public readonly runsOn = "client" as const;

  public readonly events = new OpenFeatureEventEmitter();

  /**
   * Client-evaluated keys: the single FeatureHub context the web paradigm
   * evaluates against; created in `initialize`, rebuilt on `onContextChange`,
   * and reused across resolutions.
   */
  private context?: ClientContext;
  private currentSignature?: string;

  /** initialisation was given a context it cannot use, so the first valid one starts the provider */
  private startsWithNextContext = false;
  /** why the application's context cannot be used, while contextInvalid */
  private refusal: unknown;
  /** how many context changes have not ended */
  private changesInProgress = 0;
  /**
   * Changes that would have ended while the application's context is invalid. Told of their end, OpenFeature would
   * report the provider ready, so they end with the next valid context's.
   */
  private changesHeld: Array<() => void> = [];

  constructor(options: FeatureHubWebProviderOptions) {
    super("FeatureHubWebProvider", options);
  }

  protected get eventSink(): ProviderEventSink {
    // the SDK emitter is typed with its own event enum; the string values are
    // identical across the server and web SDKs
    return this.events as unknown as ProviderEventSink;
  }

  protected get defaultTransport(): Transport {
    return "passive";
  }

  protected createConfig(): FeatureHubConfig {
    return new EdgeFeatureHubConfig(this.host, this.apiKey);
  }

  async initialize(context?: EvaluationContext): Promise<void> {
    if (this.clientEval) {
      // initialised again without being closed, its first try having failed, say: that config is not used again
      if (this.config) await this.onClose();
      const cfg = this.startConfig();
      this.useContext(context);
      await this.awaitReady(cfg);
      return;
    }

    let known: EvaluationContext | undefined;
    let signature: string;
    try {
      contextSignature(context); // one FeatureHub cannot represent
      if (this.user) this.usableSignature(context);
      if (this.config) await this.onClose(); // as above
      known = this.knownContext();
      signature = this.usableSignature(context);
    } catch (e) {
      // before anything connects
      this.startsWithNextContext = true;
      throw e;
    }
    this.startsWithNextContext = false;

    const deadline = Date.now() + this.waitForReadyMs;
    // active from the start, as features held already are the known context's, and a store's are taken to be the first's
    this.activeSignature = known ? contextSignature(known) : signature;
    const cfg = this.startConfig();
    await this.changeContextBy(deadline, cfg, this.changeContext(cfg, context));
    await this.awaitReady(cfg, Math.max(0, deadline - Date.now()));
    // the application has given one it cannot use meanwhile, and OpenFeature would report the provider ready
    if (this.contextInvalid) throw this.refusal;
  }

  override async onClose(): Promise<void> {
    this.startsWithNextContext = false;
    this.releaseHeldChanges();
    await super.onClose();
  }

  /**
   * Keeps the single evaluation context in step with the OpenFeature client
   * context. With a server-evaluated key its features have to be fetched:
   * OpenFeature reports RECONCILING until the promise settles.
   */
  onContextChange(
    _oldContext: EvaluationContext,
    newContext: EvaluationContext,
  ): Promise<void> | void {
    const cfg = this.config;
    if (!cfg && !this.startsWithNextContext) {
      // closed: there is nothing to change, but it is still for its one user
      return this.closedWithUser ? this.checkUserWhileClosed(newContext) : undefined;
    }
    if (this.clientEval) {
      this.useContext(newContext);
      this.repeatStale();
      return;
    }

    let signature: string;
    try {
      signature = this.usableSignature(newContext);
    } catch (e) {
      return this.refuseContext(e);
    }
    this.contextInvalid = false;
    if (!cfg) {
      return this.startWith(newContext);
    }

    if (this.stopped) {
      // nothing can be fetched: the last features serve only the context they belong to
      this.activeSignature = signature;
      this.describeContext(cfg, newContext);
    } else if (signature !== this.activeSignature || signature !== this.heldSignature) {
      return this.reconcile(cfg, newContext, signature);
    } else if (
      !this.sourceAnswered ||
      (cfg.repository() as InternalFeatureRepository).contextAnswered === false
    ) {
      // only a store, or a connection that has been replaced, has brought features for it, and they stay in use: if the
      // request for FeatureHub's failed, nothing else may ask for them again. One still being made is not repeated
      void this.describeContext(cfg, newContext)
        .build()
        .catch(() => {});
    }

    if (this.changesHeld.length > 0) {
      return this.endChange();
    }
    this.repeatStale();
  }

  /** a rejection, as in refuseContext, but there is no state to keep: initialising again starts afresh */
  private async checkUserWhileClosed(context: EvaluationContext): Promise<void> {
    this.usableSignature(context);
  }

  /**
   * featurehub-protocol.yaml providers.context_change.invalid_context: an error until a valid context is given. It is
   * a rejection, not thrown at once, as OpenFeature miscounts the changes in progress after one that throws.
   */
  private async refuseContext(error: unknown): Promise<void> {
    this.contextInvalid = true;
    this.refusal = error;
    await Promise.resolve();
    if (this.changesInProgress > 0) {
      // OpenFeature only emits its own once no other change is in progress
      this.eventSink.emit("PROVIDER_ERROR", {
        message: error instanceof Error ? error.message : String(error),
        errorCode: ErrorCode.INVALID_CONTEXT,
      });
    }
    throw error;
  }

  /** initialises, with the first context that it can */
  private async startWith(context: EvaluationContext): Promise<void> {
    try {
      await this.initialize(context);
    } catch (e) {
      if (e instanceof ProviderFatalError) {
        // OpenFeature takes a failed context change for an ordinary error, whatever it was
        setTimeout(
          () =>
            this.eventSink.emit("PROVIDER_ERROR", {
              message: e.message,
              errorCode: ErrorCode.PROVIDER_FATAL,
            }),
          0,
        );
      }
      throw e;
    }
  }

  private async reconcile(
    cfg: FeatureHubConfig,
    context: EvaluationContext,
    signature: string,
  ): Promise<void> {
    this.changesInProgress++;
    try {
      // asked again for the context still awaited: only what is left of the first wait. After that, or once nothing
      // more will come, it is a new try
      const again =
        signature === this.activeSignature &&
        !this.requestFailed &&
        Date.now() < this.contextChangedAt + this.waitForReadyMs;
      const deadline = (again ? this.contextChangedAt : Date.now()) + this.waitForReadyMs;

      if (again) {
        await this.contextRequest;
      } else {
        await this.changeContextBy(deadline, cfg, this.changeContext(cfg, context));
      }
      try {
        // with an interval of 0 nothing asks again
        // (featurehub-protocol.yaml polling_transport.passive_polling.awaiting_with_zero_interval)
        if (this.requestFailed && cfg.readiness !== Readyness.Ready) throw this.contextNotReady();
        await this.awaitActiveContext(cfg, deadline);
      } catch (e) {
        // resolutions say so (PROVIDER_NOT_READY) until the features arrive, which may be later
        if (!(e instanceof ContextNotReadyError)) throw e;
        if (this.activeSignature === signature && !this.stopped) this.contextTimedOut = true;
      }

      if (this.contextInvalid && this.config === cfg) {
        await new Promise<void>((resolve) => this.changesHeld.push(resolve));
      } else {
        await this.endChange();
      }
    } finally {
      this.changesInProgress--;
    }
  }

  private async endChange(): Promise<void> {
    if (this.releaseHeldChanges()) {
      // OpenFeature reports the change once every one has ended, so this one has to be the last
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    this.repeatStale(); // it may have stopped meanwhile
  }

  private releaseHeldChanges(): boolean {
    const held = this.changesHeld.splice(0);
    held.forEach((end) => end());
    return held.length > 0;
  }

  resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    context: EvaluationContext,
    logger: Logger,
  ): ResolutionDetails<boolean> {
    return this.resolve(
      flagKey,
      context,
      "boolean",
      defaultValue,
      logger,
    ) as ResolutionDetails<boolean>;
  }

  resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    context: EvaluationContext,
    logger: Logger,
  ): ResolutionDetails<string> {
    return this.resolve(
      flagKey,
      context,
      "string",
      defaultValue,
      logger,
    ) as ResolutionDetails<string>;
  }

  resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
    context: EvaluationContext,
    logger: Logger,
  ): ResolutionDetails<number> {
    return this.resolve(
      flagKey,
      context,
      "number",
      defaultValue,
      logger,
    ) as ResolutionDetails<number>;
  }

  resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    context: EvaluationContext,
    logger: Logger,
  ): ResolutionDetails<T> {
    return this.resolve(flagKey, context, "object", defaultValue, logger) as ResolutionDetails<T>;
  }

  private resolve(
    flagKey: string,
    context: EvaluationContext,
    kind: "boolean" | "string" | "number" | "object",
    defaultValue: unknown,
    logger: Logger,
  ): ResolutionDetails<unknown> {
    if (this.contextInvalid || this.startsWithNextContext || this.closedWithUser) {
      try {
        this.usableSignature(context);
      } catch (e) {
        if (e instanceof InvalidContextError) return invalidContextResolution(defaultValue, e);
        throw e;
      }
    }

    if (this.clientEval) {
      return this.resolveSync(flagKey, kind, defaultValue, logger, () =>
        captureFeature(this.contextFor(context).feature(flagKey)),
      );
    }

    const resolution = this.resolveSync(flagKey, kind, defaultValue, logger, () => {
      this.checkHeld(this.usableSignature(context));
      return captureFeature(this.sharedContext!.feature(flagKey));
    });
    return !this.stopped && this.heldSignature !== this.activeSignature
      ? asStale(resolution)
      : resolution;
  }

  /**
   * featurehub-protocol.yaml single_context.synchronous_resolution: a resolution cannot wait, so while a
   * context change is in progress it uses the previous context's features, for up to waitForReadyMs.
   * @throws ContextNotReadyError if the features held cannot be used for the context
   */
  private checkHeld(signature: string): void {
    if (signature === this.heldSignature && signature === this.activeSignature) {
      return;
    }
    // another context than the application's (another domain's, say): there is only one
    if (this.stopped || signature !== this.activeSignature) {
      throw this.contextNotReady();
    }
    if (this.contextTimedOut || Date.now() - this.contextChangedAt > this.waitForReadyMs) {
      this.refreshIfStale(this.config!);
      throw this.contextNotReady();
    }
  }

  /**
   * Returns the single stored context. It is rebuilt when the supplied context
   * differs from the stored one — normally `onContextChange` has already done
   * this, but a context set before the provider was registered still self-heals
   * here without rebuilding on every resolution.
   */
  private contextFor(context: EvaluationContext): ClientContext {
    const signature = contextSignature(context);
    if (!this.context || signature !== this.currentSignature) {
      this.applyContext(context);
    }
    return this.context!;
  }

  /** a context it cannot use is only an error to those who resolve with it, as there is nothing to fetch */
  private useContext(context: EvaluationContext | undefined): void {
    try {
      this.applyContext(context);
    } catch (e) {
      if (!(e instanceof InvalidContextError)) throw e;
    }
  }

  private applyContext(context: EvaluationContext | undefined): void {
    this.context = this.config!.context(toContextRecord(context));
    this.currentSignature = contextSignature(context);
  }
}
