import type {
  EvaluationContext,
  JsonValue,
  Logger,
  Provider,
  ProviderMetadata,
  ResolutionDetails,
} from "@openfeature/web-sdk";
import { OpenFeatureEventEmitter } from "@openfeature/web-sdk";
import type { ClientContext, FeatureHubConfig } from "featurehub-javascript-client-sdk";
import { EdgeFeatureHubConfig } from "featurehub-javascript-client-sdk";
import {
  asStale,
  type BaseProviderOptions,
  captureFeature,
  ContextNotReadyError,
  contextSignature,
  FeatureHubProviderCore,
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
    // a context FeatureHub cannot represent fails before anything connects
    const signature = contextSignature(context);

    if (this.clientEval) {
      const cfg = this.startConfig();
      this.applyContext(context);
      await this.awaitReady(cfg);
      return;
    }

    const deadline = Date.now() + this.waitForReadyMs;
    // active from the start, as features a store has are taken to be the first context's
    this.activeSignature = signature;
    const cfg = this.startConfig();
    await this.within(deadline, this.changeContext(cfg, context));
    await this.awaitReady(cfg, Math.max(0, deadline - Date.now()));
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
    if (!cfg) {
      return;
    }
    if (this.clientEval) {
      this.applyContext(newContext);
      this.repeatStale();
      return;
    }

    const signature = contextSignature(newContext);
    if (this.stopped) {
      // nothing can be fetched: the last features serve only the context they belong to
      this.activeSignature = signature;
      this.repeatStale();
      return;
    }
    if (signature === this.activeSignature && signature === this.heldSignature) {
      return;
    }
    return this.reconcile(cfg, newContext, signature);
  }

  private async reconcile(
    cfg: FeatureHubConfig,
    context: EvaluationContext,
    signature: string,
  ): Promise<void> {
    const deadline = Date.now() + this.waitForReadyMs;
    if (signature !== this.activeSignature) {
      await this.within(deadline, this.changeContext(cfg, context));
    }
    try {
      await this.awaitActiveContext(cfg, deadline);
    } catch (e) {
      // resolutions say so (PROVIDER_NOT_READY) until the features arrive, which may be later
      if (!(e instanceof ContextNotReadyError)) throw e;
      if (this.activeSignature === signature && !this.stopped) this.contextTimedOut = true;
    }
    this.repeatStale(); // it may have stopped meanwhile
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
    if (this.clientEval) {
      return this.resolveSync(flagKey, kind, defaultValue, logger, () =>
        captureFeature(this.contextFor(context).feature(flagKey)),
      );
    }

    const resolution = this.resolveSync(flagKey, kind, defaultValue, logger, () => {
      this.checkHeld(contextSignature(context));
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
    if (Date.now() - this.contextChangedAt > this.waitForReadyMs) {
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

  private applyContext(context: EvaluationContext | undefined): void {
    this.context = this.config!.context(toContextRecord(context));
    this.currentSignature = contextSignature(context);
  }
}
