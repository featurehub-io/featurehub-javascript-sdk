import type { ClientContext, ContextRecord } from "./client_context";
import { ClientFeatureRepository } from "./client_feature_repository";
import { closeAll } from "./close_all";
import { ClientEvalFeatureContext, ServerEvalFeatureContext } from "./context_impl";
import type { EdgeService } from "./edge_service";
import {
  ConfigurationClosedError,
  EdgeType,
  type ExtraHeaders,
  type FeatureHubConfig,
  fhLog,
  InvalidConfigurationError,
  type ReadinessListenerHandle,
  type ReadOnlyStore,
  validatePollInterval,
} from "./feature_hub_config";
import type { FeatureStateHolder } from "./feature_state";
import {
  type ConnectionEventListener,
  type EdgeServiceProvider,
  type RawUpdateFeatureListener,
  Readyness,
  type ReadynessListener,
} from "./featurehub_repository";
import type { FeatureValueInterceptor } from "./interceptors";
import type { InternalFeatureRepository } from "./internal_feature_repository";
import { FeatureHubNetwork } from "./network";
import { ownParameters, splitUrl } from "./network/request_url";
import {
  DefaultUsagePlugin,
  isUsageEventWithFeature,
  type UsageEvent,
  type UsagePlugin,
} from "./usage/usage";
import { UsageAdapter } from "./usage/usage_adapter";

export const defaultEdgeTypeProviderConfig: {
  // undefined: no default interval, so polling must be given one (FEATUREHUB_CONNECT_TYPE without an interval)
  defaultTimeoutInMilliseconds: number | undefined;
  defaultEdgeProvider: EdgeType;
} = {
  defaultTimeoutInMilliseconds: 180000,
  defaultEdgeProvider: EdgeType.REST_ACTIVE,
};

// the SDK's own query parameters, which a host's query string may not repeat
const sdkQueryParameters = ["apiKey", "contextSha", "sdk_version", "xfeaturehub"];

// this is an async plugin so the process of polling will become async
class PassiveRestUsagePlugin extends DefaultUsagePlugin {
  private readonly _config: EdgeFeatureHubConfig;

  constructor(config: EdgeFeatureHubConfig) {
    super();
    this._config = config;
  }

  send(event: UsageEvent): void {
    if (isUsageEventWithFeature(event)) this._config.refreshFromRead();
  }
}

class NoopEdgeService implements EdgeService {
  contextChange(_header: string): Promise<void> {
    return Promise.resolve();
  }

  clientEvaluated(): boolean {
    return false;
  }

  requiresReplacementOnHeaderChange(): boolean {
    return false;
  }

  close(): void {}

  poll(_fromUsage?: boolean): Promise<void> {
    return Promise.resolve();
  }
}

const noopEdgeServiceProvider: EdgeServiceProvider = () => new NoopEdgeService();

export interface EdgeFeatureHubConfigOptions {
  /** get the features from a shared store alone: see {@link EdgeFeatureHubConfig.readOnly} */
  readOnly?: boolean;
}

export class EdgeFeatureHubConfig implements FeatureHubConfig {
  private readonly _host: string;
  private readonly _hostQuery: string;
  private readonly _originalUrl: string;
  private readonly _apiKey: string;
  private readonly _apiKeys: Array<string>;
  private _clientEval: boolean;
  private _environmentId: string | undefined;
  private readonly _url: string;
  private _repository: InternalFeatureRepository | undefined;
  private _edgeService: EdgeServiceProvider | undefined;
  // the edge service provider was given to us
  private _ownEdgeService = false;
  private _edgeServices: Array<EdgeService> = [];
  // closed, and to be told once there is another in their place
  private _closedEdgeServices: Array<EdgeService> = [];
  /** how many connections are being made: a listener told of what one reports meanwhile can make another */
  private _making = 0;
  /** tells the connections being made now that a newer one has taken their place */
  private _supersede: (() => void) | undefined;
  private _clientContext: ServerEvalFeatureContext | undefined;
  private _initialized = false;
  private _usageAdapter: UsageAdapter | undefined;
  private _usageAdapterRepository: InternalFeatureRepository | undefined;
  private _timeout: number | undefined = undefined;
  private _edgeType: EdgeType = EdgeType.STREAMING;
  private readonly _noopMode: boolean;
  private readonly _readOnly: boolean;
  private readonly _readOnlyStores: Array<ReadOnlyStore> = [];

  private _isClosed = false;
  private _extraHeaders: ExtraHeaders | undefined;

  private static _singleton: EdgeFeatureHubConfig | undefined;

  public static config(url?: string, apiKey?: string): EdgeFeatureHubConfig {
    if (EdgeFeatureHubConfig._singleton && !EdgeFeatureHubConfig._singleton.isClosed) {
      if (
        EdgeFeatureHubConfig._singleton._originalUrl == (url ?? "") &&
        EdgeFeatureHubConfig._singleton._apiKey == (apiKey ?? "")
      ) {
        return EdgeFeatureHubConfig._singleton;
      }

      EdgeFeatureHubConfig._singleton.forceClose();
    }

    EdgeFeatureHubConfig._singleton = new EdgeFeatureHubConfig(url, apiKey);

    return EdgeFeatureHubConfig._singleton;
  }

  /**
   * A config whose features come from a shared store alone, such as Redis (feature-store.yaml read_only): it never
   * connects to FeatureHub, and the store is only read. Something else has to keep the store up to date. Create the
   * store with this config before using it.
   *
   * @param apiKey - a client-evaluated API key (one containing a *). It names the environment, and is sent nowhere
   * @throws InvalidConfigurationError if there is no API key, or it is a server-evaluated one
   */
  public static readOnly(apiKey?: string): EdgeFeatureHubConfig {
    return new EdgeFeatureHubConfig(undefined, apiKey, { readOnly: true });
  }

  constructor(host?: string, apiKey?: string, options?: EdgeFeatureHubConfigOptions) {
    this._edgeType = defaultEdgeTypeProviderConfig.defaultEdgeProvider;
    this._timeout = defaultEdgeTypeProviderConfig.defaultTimeoutInMilliseconds;
    this._readOnly = options?.readOnly === true;

    if (this._readOnly) {
      if (!apiKey) {
        throw new InvalidConfigurationError(
          "read-only mode needs an API key, as it names the environment whose features are in the store",
        );
      }
      if (!apiKey.includes("*")) {
        throw new InvalidConfigurationError(
          "read-only mode needs a client-evaluated API key (one containing a *): the features of a " +
            "server-evaluated one are for a single context, so they cannot be shared in a store",
        );
      }
      const parts = apiKey.split("/");
      if (parts.length < 2 || !(parts.length === 2 ? parts[0] : parts[1])) {
        throw new InvalidConfigurationError(
          "read-only mode needs an API key that names its environment (<environment id>/<key>), as the store's " +
            "features are kept by environment",
        );
      }

      // whatever host was given is not used
      this._noopMode = false;
      this._apiKey = apiKey;
      this._apiKeys = [apiKey];
      this._clientEval = true;
      this._originalUrl = "";
      this._host = "";
      this._hostQuery = "";
      this._url = "";

      fhLog.trace("creating new featurehub config in read-only mode (features come from a store).");
      return;
    }

    if (!host || !apiKey) {
      this._noopMode = true;
      this._apiKey = "";
      this._originalUrl = "";
      this._host = "";
      this._hostQuery = "";
      this._url = "";
      this._apiKeys = [];
      this._clientEval = false;

      fhLog.trace(`creating new featurehub config in noop mode (no edge connection).`);
      return;
    }

    this._noopMode = false;
    this._apiKey = apiKey;
    this._originalUrl = host;

    // featurehub-protocol.yaml featurehub_edge.request_url: a host that already carries a query string keeps it,
    // ahead of the SDK's parameters, which it may not repeat
    const [base, query] = splitUrl(host);
    this._host = base.replace(/\/+$/, "");
    // a host may be given with its /features, but a server can also be named features
    if (this._host.endsWith("/features") && !this._host.endsWith("://features")) {
      this._host = this._host.slice(0, -"/features".length).replace(/\/+$/, "");
    }
    this._host += "/";
    this._hostQuery = ownParameters(query, sdkQueryParameters).join("&");

    fhLog.trace(
      `creating new featurehub config with edge type ${this._edgeType} and timeout ${this._timeout}.`,
    );

    this._apiKeys = [apiKey];

    this._clientEval = this._apiKey.includes("*");

    this._url = this._host + "features/" + this._apiKey;
  }

  /**
   * @deprecated use addReadinessListener
   * @param listener
   */
  public addReadynessListener(listener: ReadynessListener): number {
    return this.addReadinessListener(listener);
  }

  public addValueInterceptor(interceptor: FeatureValueInterceptor): void {
    if (this._isClosed) return;
    this.repository().addValueInterceptor(interceptor);
  }

  public get readyness(): Readyness {
    if (this._isClosed) return Readyness.NotReady;
    return this.repository().readyness;
  }

  public get readiness(): Readyness {
    if (this._isClosed) return Readyness.NotReady;
    return this.repository().readyness;
  }

  public feature(name: string): FeatureStateHolder {
    if (this._isClosed) throw new ConfigurationClosedError("feature");
    if (this.clientEvaluated()) {
      throw new Error(
        "You cannot use this method for client evaluated keys, please get a context with .newContext()",
      );
    }

    return this.sharedContext(this.repository(), this.edgeServiceProvider()).feature(name);
  }

  public apiKey(apiKey: string): FeatureHubConfig {
    if (this._readOnly) {
      throw new InvalidConfigurationError(
        "read-only mode takes one API key, as the store holds one environment's features",
      );
    }
    this._apiKeys.push(apiKey);
    return this;
  }

  public clientEvaluated(): boolean {
    return this._clientEval;
  }

  getApiKeys(): string[] {
    return Object.assign([], this._apiKeys);
  }

  getHost(): string {
    return this._host;
  }

  get sendsContext(): boolean {
    // with no connection the features come from stores, unless there is a transport of the application's own
    return !this._clientEval && (!this._noopMode || this._ownEdgeService);
  }

  get pollsOnce(): boolean {
    const interval = this._timeout ?? defaultEdgeTypeProviderConfig.defaultTimeoutInMilliseconds;
    return this._edgeType !== EdgeType.STREAMING && interval === 0;
  }

  get isReadOnly(): boolean {
    return this._readOnly;
  }

  addReadOnlyStore(store: ReadOnlyStore): void {
    if (this._isClosed) throw new ConfigurationClosedError("addReadOnlyStore");
    this._readOnlyStores.push(store);
  }

  hostQuery(): string {
    return this._hostQuery;
  }

  context(context?: ContextRecord): ClientContext {
    if (this._isClosed) throw new ConfigurationClosedError("context");
    const ctx = this.newContext();

    if (context) {
      ctx.attributes = context;
    }

    return ctx;
  }

  newContext(
    repository?: InternalFeatureRepository,
    edgeService?: EdgeServiceProvider,
  ): ClientContext {
    if (this._isClosed) throw new ConfigurationClosedError("newContext");
    repository = repository || this.repository();
    edgeService = edgeService || this.edgeServiceProvider();

    // with no connection the features come from stores, and are evaluated here for any number of users
    // (featurehub-protocol.yaml providers.local_evaluation_rule)
    if (this._clientEval || edgeService === noopEdgeServiceProvider) {
      return new ClientEvalFeatureContext(
        repository,
        this.getOrCreateEdgeService(edgeService, repository),
        () => this._edgeServices[0],
      );
    }

    const context = this.sharedContext(repository, edgeService);
    // featurehub-protocol.yaml transport.replaced_connection.carry_on: building it makes a connection in place of the
    // one that was closed, for every context the application has
    if (this._edgeServices.length === 0 && this._closedEdgeServices.length > 0) {
      context.connectionClosed();
    }
    return context;
  }

  /** the one context there is with a server-evaluated key */
  private sharedContext(
    repository: InternalFeatureRepository,
    edgeService: EdgeServiceProvider,
  ): ServerEvalFeatureContext {
    // if they are using a server evaluated key, then we don't change the context, we tell the context about the
    // updated context and it refreshes the existing connection.
    if (!this._clientContext) {
      this._clientContext = new ServerEvalFeatureContext(repository, () =>
        this.getOrCreateEdgeService(edgeService, repository),
      );
    }

    // we are reference counting the client
    this._clientContext.addClient();

    return this._clientContext;
  }

  public get edgeConnected(): boolean {
    return this._edgeServices.length > 0;
  }

  /** With passive polling, a feature being read is what asks FeatureHub for features, once they are out of date */
  refreshFromRead(): void {
    if (this.edgeType === EdgeType.REST_PASSIVE && this.edgeConnected) {
      this.edgePollFromUsage();
    }
  }

  public edgePollFromUsage() {
    // once FeatureHub has rejected the connection, which was logged then, nothing more is requested
    if (this._isClosed || this.connectionFailed) return;
    // nothing awaits this: unhandled, a failed refresh would end a Node process. The features held are still used
    this._edgeServices.forEach(async (e) => {
      try {
        await e.poll(true);
      } catch (failure) {
        fhLog.error("a refresh failed, using the features held", failure);
      }
    });
  }

  private getOrCreateEdgeService(
    edgeServSupplier: EdgeServiceProvider,
    repository?: InternalFeatureRepository,
  ): EdgeService {
    if (this._edgeServices.length === 0) {
      return this.createEdgeService(edgeServSupplier, repository);
    }

    return this._edgeServices[0]!;
  }

  private createEdgeService(
    edgeServSupplier: EdgeServiceProvider,
    repository?: InternalFeatureRepository,
  ): EdgeService {
    if (this._readOnly && this._readOnlyStores.length === 0) {
      throw new InvalidConfigurationError(
        "read-only mode needs a shared store, such as featurehub-store-redis: create it with this config first",
      );
    }

    const target = repository ?? this.repository();
    const replacing =
      this._closedEdgeServices.length > 0 || this._making > 0
        ? target.replacingConnection?.()
        : undefined;
    let es: EdgeService | undefined;
    const making = target.makingConnection?.();
    const outer = this._supersede;
    this._supersede = () => {
      making?.superseded();
      outer?.();
    };
    this._making++;
    try {
      // read-only mode never connects, whatever the connection mode and its interval are
      es = this._readOnly
        ? new NoopEdgeService()
        : edgeServSupplier(target, this, this._edgeType, this.pollInterval());
    } catch (e) {
      making?.made(false);
      // what it was replacing has been replaced by another if a listener made one meanwhile
      if (this._edgeServices.length === 0) replacing?.notMade();
      throw e;
    } finally {
      this._making--;
      this._supersede = outer;
    }

    // it reported something as it was made, and a listener told of that has already replaced it
    const newer = this._edgeServices[0];
    if (newer !== undefined) {
      making?.made(newer === es);
      if (newer !== es) {
        es.close();
        es.replaced?.();
      }
      replacing?.made();
      return this._edgeServices[0] ?? newer;
    }

    this._initialized = true;

    const closed = this._closedEdgeServices;
    this._closedEdgeServices = [];
    this._edgeServices.push(es);
    this._supersede?.(); // those that were still being made when this one was
    closed.forEach((edge) => {
      // the application's provider can give the same one each time
      if (edge !== es) edge.replaced?.();
    });
    // last, as these tell listeners, which may use the new one, or have replaced it too
    making?.made(true);
    replacing?.made();
    return this._edgeServices[0] ?? es;
  }

  /** the interval polling uses, which must have been given (in code or the environment) and be valid */
  private pollInterval(): number {
    const interval = this._timeout ?? defaultEdgeTypeProviderConfig.defaultTimeoutInMilliseconds;

    if (this._edgeType === EdgeType.STREAMING) {
      return interval ?? 0;
    }

    if (interval === undefined) {
      throw new InvalidConfigurationError(
        "polling needs an interval: pass one to restActive() or restPassive(), or set FEATUREHUB_CONNECT_INTERVAL",
      );
    }

    return validatePollInterval(interval);
  }

  close(): void {
    if (this._isClosed) return;
    // we can have multiple consumers of the ServerEval context, and they may issue closes on this, which we don't want
    if (this._clientContext) {
      if (this._clientContext.removeClient()) {
        this.forceClose();
      }
    } else {
      this.forceClose();
    }
  }

  closeEdge(): void {
    if (this._isClosed) return;
    const edges = [...this._edgeServices];

    this._edgeServices.length = 0;

    closeAll([...edges], (es) => es.close());
    this._closedEdgeServices.push(...edges);
  }

  forceClose(): void {
    fhLog.trace(`force close requested`);
    this.closeEdge();
    this._initialized = false;
    this._isClosed = true;
    this._clientContext?.configClosed();
    this._usageAdapter?.close();
    this._usageAdapter = undefined;
    // they do not follow the repository, so it does not close them
    closeAll(this._readOnlyStores, (store) => store.close());
    this._repository?.close();
    this._repository = undefined;
    this._clientContext = undefined;
  }

  get isClosed(): boolean {
    return this._isClosed;
  }

  get closed(): boolean {
    return !this._initialized;
  }

  get initialized(): boolean {
    return this._initialized;
  }

  private _firstRequestFailed = false;

  init(): FeatureHubConfig {
    if (this._isClosed) return this;
    // with a client-evaluated key and an interval of 0, only this asks again (featurehub-protocol.yaml
    // polling_transport.context_changed.initialised_again)
    this.start(
      this._firstRequestFailed &&
        this.pollsOnce &&
        this.clientEvaluated() &&
        !this.connectionFailed && // for good
        !(this._edgeServices[0]?.answered ?? this.repository().contextAnswered),
    );
    return this;
  }

  private start(askAgain = false): void {
    if (this._isClosed) return;
    if (!this._initialized || askAgain) {
      this._firstRequestFailed = false;
      // ensure the repository exists
      this.repository();

      // ensure the edge service provider exists
      const edge = this.getOrCreateEdgeService(this.edgeServiceProvider());
      (askAgain && edge.pollAgain ? edge.pollAgain() : edge.poll()).catch((e) => {
        this._firstRequestFailed = true;
        fhLog.error(`Failed to connect to FeatureHub Edge ${e}`);
      });
    }
  }

  get builtContext(): ContextRecord | undefined {
    return this._clientContext?.built;
  }

  prepareConnection(): void {
    if (this._isClosed || this._initialized) return;
    this.repository();
    this.getOrCreateEdgeService(this.edgeServiceProvider());
  }

  async waitForReady(timeoutMs = 10000, endIfOnlyRequestFails = false): Promise<Readyness> {
    this.start();

    const deadline = Date.now() + timeoutMs;

    while (this.readiness !== Readyness.Ready) {
      if (this._isClosed || Date.now() >= deadline) break;
      if (endIfOnlyRequestFails && this._firstRequestFailed && this.pollsOnce) break;
      // nothing will make it ready: it failed before any features, or it holds the last features it will get
      if (this.readiness === Readyness.Failed) break;
      if (
        this.readiness === Readyness.Stale &&
        !this._isClosed &&
        (this.repository().connectionFailed || this.repository().environmentStale)
      ) {
        break;
      }
      await this.readinessMayHaveChanged(Math.min(200, deadline - Date.now()));
    }

    return this.readiness;
  }

  /** resolves once readiness changes or the connection stops, or after the time given */
  private readinessMayHaveChanged(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const repository = this._isClosed ? undefined : this.repository();
      const done = () => {
        clearTimeout(timer);
        repository?.removeReadinessListener(onReadiness);
        repository?.removeConnectionEventListener(done);
        resolve();
      };
      // a listener is told the readiness there is as it is added, and that is not a change
      let added = false;
      const onReadiness = () => {
        if (added) done();
      };
      const timer = setTimeout(done, ms);
      repository?.addReadinessListener(onReadiness);
      added = true;
      repository?.addConnectionEventListener(done);
    });
  }

  edgeServiceProvider(edgeServ?: EdgeServiceProvider): EdgeServiceProvider {
    if (this._isClosed) throw new ConfigurationClosedError("edgeServiceProvider");
    if (edgeServ != null) {
      this._edgeService = edgeServ;
      this._ownEdgeService = true;
    } else if (this._edgeService == null) {
      this._edgeService = this._noopMode
        ? noopEdgeServiceProvider
        : FeatureHubNetwork.defaultEdgeServiceSupplier;
    }

    return this._edgeService;
  }

  addUsagePlugin(plugin: UsagePlugin): FeatureHubConfig {
    if (this._isClosed) return this;
    if (!this._initialized || !this._repository) {
      this.repository();
    }

    this._usageAdapter!.registerPlugin(plugin);

    return this;
  }

  repository(repository?: InternalFeatureRepository): InternalFeatureRepository {
    if (this._isClosed) throw new ConfigurationClosedError("repository");
    if (repository != null) {
      this._repository = repository;
    } else if (this._repository == null) {
      this._repository = new ClientFeatureRepository();
    }

    // The usage adapter subscribes to the repository and nothing removes that
    // subscription, so it has to be created once per repository rather than on every
    // call. newContext() calls this method, so creating one here unconditionally leaked
    // a usage stream per context, and every feature evaluation then fanned out over all
    // of them.
    if (this._usageAdapterRepository !== this._repository) {
      this._usageAdapter?.close();
      this._usageAdapter = new UsageAdapter(this._repository);
      this._usageAdapter.registerPlugin(new PassiveRestUsagePlugin(this));
      this._usageAdapterRepository = this._repository;
      // later, as usage is told, so that the read does not wait
      this._repository.absentFeatureRead = () =>
        void Promise.resolve().then(() => this.refreshFromRead());
    }

    return this._repository;
  }

  url(): string {
    return this._url;
  }

  featureUrl(): string {
    if (this._readOnly) return "";

    if (this.edgeType === EdgeType.STREAMING) {
      return this._hostQuery ? `${this._url}?${this._hostQuery}` : this._url;
    }

    const query = [this._hostQuery, ...this._apiKeys.map((a) => "apiKey=" + encodeURIComponent(a))]
      .filter((p) => p.length > 0)
      .join("&");
    return `${this._host}features?${query}`;
  }

  addReadinessListener(listener: ReadynessListener, ignoreNotReadyOnRegister?: boolean): number {
    if (this._isClosed) throw new ConfigurationClosedError("addReadinessListener");
    return this.repository().addReadinessListener(listener, ignoreNotReadyOnRegister);
  }

  removeReadinessListener(listener: ReadynessListener | number) {
    if (this._isClosed) return;
    this.repository().removeReadinessListener(listener);
  }

  get connectionFailed(): boolean {
    if (this._isClosed) return false;
    return this.repository().connectionFailed;
  }

  get environmentStale(): boolean {
    if (this._isClosed) return false;
    return this.repository().environmentStale;
  }

  addConnectionEventListener(listener: ConnectionEventListener): ReadinessListenerHandle {
    if (this._isClosed) throw new ConfigurationClosedError("addConnectionEventListener");
    return this.repository().addConnectionEventListener(listener);
  }

  removeConnectionEventListener(listener: ConnectionEventListener | ReadinessListenerHandle) {
    if (this._isClosed) return;
    this.repository().removeConnectionEventListener(listener);
  }

  restActive(intervalInMilliseconds?: number): FeatureHubConfig {
    if (this._isClosed) return this;
    if (intervalInMilliseconds !== undefined) {
      // 0 is a valid interval: poll once and stop
      this._timeout = validatePollInterval(intervalInMilliseconds);
    }

    this._edgeType = EdgeType.REST_ACTIVE;
    return this;
  }

  restPassive(cacheTimeoutInMilliseconds?: number): FeatureHubConfig {
    if (this._isClosed) return this;
    if (cacheTimeoutInMilliseconds !== undefined) {
      // 0 is a valid interval: poll once and stop
      this._timeout = validatePollInterval(cacheTimeoutInMilliseconds, "the cache timeout");
    }

    this._edgeType = EdgeType.REST_PASSIVE;

    return this;
  }

  streaming(): FeatureHubConfig {
    if (this._isClosed) return this;
    this._edgeType = EdgeType.STREAMING;
    return this;
  }

  headers(headers: ExtraHeaders | undefined): FeatureHubConfig {
    this._extraHeaders = headers;
    return this;
  }

  extraHeaders(): Record<string, string> {
    if (typeof this._extraHeaders === "function") {
      try {
        return this._extraHeaders() ?? {};
      } catch (e) {
        fhLog.error("[featurehubsdk] the extra headers function failed, sending none", e);
        return {};
      }
    }

    return this._extraHeaders ?? {};
  }

  get edgeSupplierTimeout(): number {
    return this._timeout ?? defaultEdgeTypeProviderConfig.defaultTimeoutInMilliseconds ?? 0;
  }

  get edgeType(): EdgeType {
    return this._edgeType;
  }

  set isClientEvaluated(clientEvaluated: boolean) {
    if (this._noopMode) {
      this._clientEval = clientEvaluated;
    }
  }

  get environmentId(): string {
    if (this._environmentId) return this._environmentId;

    const parts = this._apiKey.split("/");

    if (parts.length >= 3) {
      this._environmentId = parts[1]!;
    } else if (parts.length == 2) {
      this._environmentId = parts[0]!;
    } else if (this._noopMode) {
      // this is just a random one
      this._environmentId = "569b0129-d53d-4516-a818-9154af601047";
    } else {
      // a valid unknown one usually for testing
      this._environmentId = "3ea0f571-c153-48bf-9543-df76c6f9ca50";
    }

    return this._environmentId;
  }

  registerRawUpdateFeatureListener(listener: RawUpdateFeatureListener): void {
    if (this._isClosed) return;

    this.repository().registerRawUpdateFeatureListener(listener);
  }

  get isReady(): boolean {
    return this.readiness === Readyness.Ready;
  }
}
