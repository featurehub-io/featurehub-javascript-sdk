import type {
  EvaluationContext,
  JsonValue,
  Logger,
  Provider,
  ProviderMetadata,
  ResolutionDetails,
} from "@openfeature/server-sdk";
import { OpenFeatureEventEmitter } from "@openfeature/server-sdk";
import type { FeatureHubConfig } from "featurehub-javascript-node-sdk";
import { EdgeFeatureHubConfig, Readyness } from "featurehub-javascript-node-sdk";
import {
  type BaseProviderOptions,
  captureFeature,
  contextSignature,
  contextUser,
  type FeatureEvaluation,
  FeatureHubProviderCore,
  type FeatureKind,
  InvalidContextError,
  invalidContextResolution,
  type ProviderEventSink,
  toContextRecord,
  type Transport,
} from "featurehub-openfeature-common";

export interface FeatureHubProviderOptions extends BaseProviderOptions<FeatureHubProviderOptions> {
  /**
   * Base URL of FeatureHub Edge, e.g. `https://edge.featurehub.io` or `http://localhost:8553`. Defaults to
   * `FEATUREHUB_EDGE_URL`.
   */
  host?: string;
  /**
   * A FeatureHub SDK API key for the environment.
   *
   * - **client-evaluated keys** (containing `*`): the feature bundle (including
   *   rollout strategies) is streamed/polled to the provider and every
   *   evaluation is performed locally against the supplied context. This is
   *   the recommended mode for Node servers handling many different users.
   * - **server-evaluated keys** (`default/...`): Edge evaluates the features
   *   for one context at a time, so the provider has one active context. A
   *   resolution for another changes it, and waits for the features to be
   *   fetched, as do those that follow, one after the other. They are for a
   *   single user (a batch process, say): use a client-evaluated key for many.
   *   The first resolution says who the user is, and one for another user is
   *   `INVALID_CONTEXT`.
   *
   * Defaults to `FEATUREHUB_CLIENT_API_KEY`, else `FEATUREHUB_SERVER_API_KEY`. With no host and no key
   * (in code or the environment), a `configFactory` can supply a config whose features come from stores.
   */
  apiKey?: string;
  /**
   * How long `initialize`, and a resolution whose context's features are not held, wait for them. Default 10s. A
   * resolution that comes while another context's features are awaited waits for those first, so it can take longer.
   */
  waitForReadyMs?: number;
  /**
   * Build the FeatureHub config yourself, to attach value interceptors, feature stores and usage plugins.
   * It is given the options with `host` and `apiKey` as resolved (from the environment if not in code).
   */
  configFactory?: (options: FeatureHubProviderOptions) => FeatureHubConfig;
  /**
   * Get the features from a shared store alone, such as Redis, which is only read: there is no connection to
   * FeatureHub, and `host`, the transport options and their environment variables are not used. It needs a
   * client-evaluated `apiKey` (else `FEATUREHUB_CLIENT_API_KEY`) and a `configFactory` that creates an
   * `EdgeFeatureHubConfig.readOnly(apiKey)` and its store. Something else has to keep the store up to date.
   */
  readOnly?: boolean;
}

// featurehub-protocol.yaml providers.environment_variables.set: present and not empty once trimmed
function environment(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Official OpenFeature provider for FeatureHub (Node.js).
 *
 * The provider holds no evaluation logic of its own: it drives a
 * [FeatureHubConfig]{@link FeatureHubConfig}, which keeps a local repository
 * of the entire feature bundle up to date (streaming, polling or passive
 * refresh), and every OpenFeature resolution is served from that local
 * repository — never with a per-flag network call.
 */
export class FeatureHubProvider
  extends FeatureHubProviderCore<FeatureHubProviderOptions>
  implements Provider
{
  public readonly metadata: ProviderMetadata = { name: "featurehub" };
  public readonly runsOn = "server" as const;

  public readonly events = new OpenFeatureEventEmitter();

  /** the last of the contexts waiting to be the one active context (server-evaluated keys) */
  private turns: Promise<unknown> = Promise.resolve();
  /** those contexts, the one whose turn it is included, by signature: its resolutions share one request and one wait */
  private waiting = new Map<string, Promise<void>>();

  /**
   * Settings not given in code come from the environment, setting by setting (featurehub-protocol.yaml
   * providers.environment_variables): FEATUREHUB_EDGE_URL, then FEATUREHUB_CLIENT_API_KEY or else
   * FEATUREHUB_SERVER_API_KEY, and, with no transport option, the node SDK's mode
   * (FEATUREHUB_CONNECT_TYPE and FEATUREHUB_CONNECT_INTERVAL; streaming when neither is set).
   */
  constructor(options: FeatureHubProviderOptions = {}) {
    super("FeatureHubProvider", options, {
      host: options.host ?? environment("FEATUREHUB_EDGE_URL"),
      apiKey:
        options.apiKey ??
        environment("FEATUREHUB_CLIENT_API_KEY") ??
        (options.readOnly ? undefined : environment("FEATUREHUB_SERVER_API_KEY")),
      readOnly: options.readOnly,
    });
  }

  protected get eventSink(): ProviderEventSink {
    // the SDK emitter is typed with its own event enum; the string values are
    // identical across the server and web SDKs
    return this.events as unknown as ProviderEventSink;
  }

  /** none: the node SDK's own, from FEATUREHUB_CONNECT_TYPE / FEATUREHUB_CONNECT_INTERVAL, else streaming */
  protected get defaultTransport(): Transport | undefined {
    return undefined;
  }

  protected createConfig(): FeatureHubConfig {
    return new EdgeFeatureHubConfig(this.host, this.apiKey);
  }

  async initialize(context?: EvaluationContext): Promise<void> {
    const deadline = Date.now() + this.waitForReadyMs;
    if (this.clientEval) {
      if (this.running) {
        // for a second domain, say. It asks for nothing, unless its features are a store's and its only request failed
        this.config?.init();
        return;
      }
      // evaluated locally, with a context created for each resolution: there is nothing to fetch first
      // initialised again without being closed, its first try having failed, say: that config is not used again
      if (this.config) await this.onClose();
      await this.awaitReady(this.startConfig());
      return;
    }

    contextSignature(context); // a context FeatureHub cannot represent fails before anything connects
    const noUserKey = contextUser(context) === undefined;
    if (this.running) {
      // for a second domain, say: nothing is fetched until a resolution needs it
      // (featurehub-protocol.yaml one_user_enforced.already_running)
      if (!noUserKey) this.usableSignature(context);
      return;
    }

    // often there is only a global context by now, so the first resolution says who the user is. One that had a user
    // before it was closed still has
    const hadUser = this.user !== undefined;
    if (hadUser) this.usableSignature(context);
    if (this.config) await this.onClose(); // as above

    const known = this.knownContext();
    // a global context does not replace the one the application has built for its user. An anonymous user has no key
    // either, so attributes given for one are theirs
    const nothingNew =
      noUserKey &&
      (contextUser(known) !== undefined || contextSignature(context) === contextSignature({}));
    const initial = known && !hadUser && nothingNew ? known : context;
    const signature = this.usableSignature(initial);
    const nobodyYet = !known && !hadUser && noUserKey;
    if (nobodyYet) this.noUserYet();
    // active from the start, as features held already are the known context's, and a store's are taken to be the first's
    this.activeSignature = known ? contextSignature(known) : signature;
    const cfg = this.startConfig();
    const changed = this.changeContext(cfg, initial);
    if (nobodyYet) this.noUserYet(); // the shared context, which did not exist before, has been built with none
    await this.changeContextBy(deadline, cfg, changed);
    await this.awaitReady(cfg, Math.max(0, deadline - Date.now()));
  }

  override async onClose(): Promise<void> {
    // resolutions waiting on the closed config must not hold up those after another initialize
    this.turns = Promise.resolve();
    this.waiting = new Map();
    await super.onClose();
  }

  async resolveBooleanEvaluation(
    flagKey: string,
    defaultValue: boolean,
    context: EvaluationContext,
    logger: Logger,
  ): Promise<ResolutionDetails<boolean>> {
    return this.resolve(flagKey, context, "boolean", defaultValue, logger) as Promise<
      ResolutionDetails<boolean>
    >;
  }

  async resolveStringEvaluation(
    flagKey: string,
    defaultValue: string,
    context: EvaluationContext,
    logger: Logger,
  ): Promise<ResolutionDetails<string>> {
    return this.resolve(flagKey, context, "string", defaultValue, logger) as Promise<
      ResolutionDetails<string>
    >;
  }

  async resolveNumberEvaluation(
    flagKey: string,
    defaultValue: number,
    context: EvaluationContext,
    logger: Logger,
  ): Promise<ResolutionDetails<number>> {
    return this.resolve(flagKey, context, "number", defaultValue, logger) as Promise<
      ResolutionDetails<number>
    >;
  }

  async resolveObjectEvaluation<T extends JsonValue>(
    flagKey: string,
    defaultValue: T,
    context: EvaluationContext,
    logger: Logger,
  ): Promise<ResolutionDetails<T>> {
    return this.resolve(flagKey, context, "object", defaultValue, logger) as Promise<
      ResolutionDetails<T>
    >;
  }

  private resolve(
    flagKey: string,
    context: EvaluationContext,
    kind: FeatureKind,
    defaultValue: unknown,
    logger: Logger,
  ): Promise<ResolutionDetails<unknown>> {
    if (!this.clientEval && (this.config || this.closedWithUser)) {
      try {
        this.usableSignature(context); // it says who the user is, even if there are no features for it yet
      } catch (e) {
        // while it is closed nothing is evaluated, which otherwise says so
        if (!this.config && e instanceof InvalidContextError) {
          return Promise.resolve(invalidContextResolution(defaultValue, e));
        }
      }
    }
    return this.resolveAsync(
      flagKey,
      kind,
      defaultValue,
      logger,
      () => this.evaluate(flagKey, context),
      this.changesContext(context),
    );
  }

  /**
   * The resolution changes the context, or comes after one that is doing so, and waits for the new one's features
   * though there have been none for any yet (featurehub-protocol.yaml single_context.asynchronous_resolution). With
   * neither, it does not wait: FeatureHub may be down, and that would hold up every flag.
   */
  private changesContext(context: EvaluationContext): boolean {
    if (this.clientEval || !this.config || !this.started || this.stopped) return false;
    try {
      return this.waiting.size > 0 || this.usableSignature(context) !== this.activeSignature;
    } catch {
      return false; // it cannot be asked for
    }
  }

  /**
   * Captures a consistent evaluation of a flag.
   *
   * - client-evaluated keys: a fresh local context is created per resolution
   *   (no shared state) and the flag is evaluated in-memory.
   * - server-evaluated keys: read from the features held, if they are this
   *   context's; otherwise the resolution waits its turn to change the context.
   */
  private async evaluate(flagKey: string, context: EvaluationContext): Promise<FeatureEvaluation> {
    const cfg = this.config!;
    if (this.clientEval) {
      return captureFeature(cfg.context(toContextRecord(context)).feature(flagKey));
    }

    const signature = this.usableSignature(context);
    if (this.holds(signature)) {
      return this.capture(flagKey);
    }

    // taken as soon as its wait ends, before the next context's turn
    await (this.waiting.get(signature) ?? this.takeTurn(cfg, context, signature));
    // closed, and perhaps started again with another context, meanwhile
    if (this.config !== cfg || !this.holds(signature)) throw this.contextNotReady();
    return this.capture(flagKey);
  }

  /**
   * Waits for the contexts before this one, then up to waitForReadyMs for its own features, so one that FeatureHub
   * does not answer for cannot use up the time of the next (featurehub-protocol.yaml
   * single_context.asynchronous_resolution).
   */
  private takeTurn(
    cfg: FeatureHubConfig,
    context: EvaluationContext,
    signature: string,
  ): Promise<void> {
    const waiting = this.waiting;
    const turn = this.turns.then(async () => {
      try {
        if (this.config !== cfg) {
          throw this.contextNotReady(); // closed meanwhile
        }
        if (!this.holds(signature)) {
          await this.holdContext(cfg, context, signature, Date.now() + this.waitForReadyMs);
        }
      } finally {
        waiting.delete(signature); // a resolution after this one failed waits again
      }
    });
    waiting.set(signature, turn);
    this.turns = turn.catch(() => {});
    return turn;
  }

  /** the features held are this context's, and no change to another is in progress */
  private holds(signature: string): boolean {
    // once the source has stopped for good, a change that was in progress has ended
    return this.heldSignature === signature && (this.stopped || this.activeSignature === signature);
  }

  private capture(flagKey: string): FeatureEvaluation {
    // read through the shared context itself (config.feature would create
    // another reference-counted context per resolution)
    return captureFeature(this.sharedContext!.feature(flagKey));
  }

  /**
   * Changes the active context, if it is another, and waits for its features. If they were asked for by an
   * earlier resolution that gave up waiting, they are waited for again without asking again.
   */
  private async holdContext(
    cfg: FeatureHubConfig,
    context: EvaluationContext,
    signature: string,
    deadline: number,
  ): Promise<void> {
    if (this.stopped) {
      throw this.contextNotReady(); // nothing can be fetched
    }
    if (this.activeSignature !== signature) {
      await this.changeContextBy(deadline, cfg, this.changeContext(cfg, context));
    }
    // with an interval of 0 nothing asks again (featurehub-protocol.yaml polling_transport.interval.zero_polls_once)
    if (this.requestFailed && cfg.readiness !== Readyness.Ready) {
      throw this.contextNotReady();
    }
    await this.awaitActiveContext(cfg, deadline);
  }
}
