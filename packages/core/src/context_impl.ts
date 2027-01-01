import type { ClientContext, ContextAttribute, ContextRecord } from "./client_context";
import { xFeatureHubHeader } from "./context_header";
import type { EdgeService } from "./edge_service";
import type { EvaluatedFeature } from "./evaluated_feature";
import {
  type EdgeServiceSupplier,
  type FeatureHubConfig,
  fhLog,
  UserChangedError,
} from "./feature_hub_config";
import type { FeatureStateHolder } from "./feature_state";
import type { FeatureStateBaseHolder } from "./feature_state_holders";
import type { FeatureHubRepository } from "./featurehub_repository";
import type { InternalFeatureRepository } from "./internal_feature_repository";
import {
  StrategyAttributeCountryName,
  StrategyAttributeDeviceName,
  StrategyAttributePlatformName,
} from "./models";
import {
  FeatureHubUsageValue,
  isUsageFeaturesCollection,
  isUsageFeaturesCollectionContext,
  type UsageEvent,
} from "./usage/usage";

export abstract class BaseClientContext implements ClientContext {
  protected readonly _repository: InternalFeatureRepository;
  protected _currentEdge: EdgeService | undefined;

  protected _userKey: string | undefined = undefined;
  protected _attributes = new Map<string, ContextAttribute>();

  protected constructor(repository: InternalFeatureRepository) {
    this._repository = repository;
  }

  private setOrClear(key: string, value: ContextAttribute): ClientContext {
    if (key === "userkey") {
      this._userKey = value?.toString();
    } else {
      if (value === undefined) {
        this._attributes.delete(key);
      } else {
        this._attributes.set(key, value);
      }
    }

    return this;
  }

  userKey(value: string | undefined): ClientContext {
    this._userKey = value;
    return this;
  }

  sessionKey(value: string | undefined): ClientContext {
    return this.setOrClear("session", value as ContextAttribute);
  }

  country(value: StrategyAttributeCountryName | undefined): ClientContext {
    return this.setOrClear("country", value as ContextAttribute);
  }

  device(value: StrategyAttributeDeviceName | undefined): ClientContext {
    return this.setOrClear("device", value as ContextAttribute);
  }

  platform(value: StrategyAttributePlatformName | undefined): ClientContext {
    return this.setOrClear("platform", value as ContextAttribute);
  }

  version(version: string | undefined): ClientContext {
    return this.setOrClear("version", version as ContextAttribute);
  }

  attributeValue(key: string, value: ContextAttribute): ClientContext {
    return this.setOrClear(key, value);
  }

  clear(): ClientContext {
    this._attributes.clear();
    return this;
  }

  get attributes(): ContextRecord {
    const base = this._userKey ? { userkey: this._userKey } : {};
    return Object.assign(base, Object.fromEntries(this._attributes.entries()));
  }

  set attributes(data: ContextRecord) {
    // copy everything except the user key
    Object.entries(data).forEach(([key, val]) => {
      const realKey = key.toString(); // in case it is a symbol
      if (realKey.toLowerCase() !== "userkey") {
        this._attributes.set(realKey, val as ContextAttribute);
      } else {
        this._userKey = val?.toString();
      }
    });
  }

  getAttr(key: string, defaultValue?: ContextAttribute): ContextAttribute {
    if (key === "userkey") {
      return this._userKey as ContextAttribute;
    }

    if (this._attributes.has(key)) {
      return this._attributes.get(key);
    }

    return defaultValue;
  }

  defaultPercentageKey(): string | undefined {
    return this._attributes.has("session")
      ? this._attributes.get("session")?.toString()
      : this._userKey;
  }

  // ---- feature related

  isEnabled(name: string): boolean {
    return this.feature(name).isEnabled();
  }

  isSet(name: string): boolean {
    return this.feature(name).isSet();
  }

  getNumber(name: string, def?: number): number | undefined {
    const fsh = this.feature(name);
    return fsh.isSet() ? fsh.getNumber() : def;
  }

  getString(name: string, def?: string): string | undefined {
    const fsh = this.feature(name);
    return fsh.isSet() ? fsh.getString() : def;
  }

  getJson(name: string, def?: unknown): unknown | undefined {
    const fsh = this.feature(name);
    if (fsh.isSet()) {
      const val = fsh.getRawJson();
      return JSON.parse(val!);
    } else {
      return def;
    }
  }

  getRawJson(name: string, def?: string): string | undefined {
    const fsh = this.feature(name);
    return fsh.isSet() ? fsh.getRawJson() : def;
  }

  getFlag(name: string, def?: boolean): boolean | undefined {
    const fsh = this.feature(name);
    return fsh.isSet() ? fsh.getBoolean() : def;
  }

  getBoolean(name: string, def?: boolean): boolean | undefined {
    const fsh = this.feature(name);
    return fsh.isSet() ? fsh.getBoolean() : def;
  }

  abstract build(): Promise<ClientContext>;

  abstract feature(name: string): FeatureStateHolder;
  // feature(name: string): FeatureStateHolder {
  //   return this._repository.feature(name);
  // }
  abstract close(): void;

  repository(): FeatureHubRepository {
    return this._repository;
  }

  // --- usage tracking

  usageUserKey() {
    return this._userKey || this.getAttr("session")?.toString();
  }

  private get usageAttributes(): ContextRecord {
    return Object.assign({}, Object.fromEntries(this._attributes.entries()));
  }

  /**
   * This is the public interface API, it is synchronous and isn't required to be async for the internal
   * poll, but tests want to be able to rely on knowing when its finished its async'ness so that is exposed.
   *
   * @param value - feature's evaluated value in this context
   */
  used(value: EvaluatedFeature): void {
    const usageProvider = this._repository.usageProvider;
    this.recordUsageEvent(
      usageProvider.createUsageFeature(
        FeatureHubUsageValue.fromFeature(value)!,
        this.usageAttributes,
        this.usageUserKey(),
      ),
    );
  }

  protected recordFeatureChangedForUser(feature: FeatureStateHolder) {
    const usageProvider = this._repository.usageProvider;
    const usage = FeatureHubUsageValue.fromFeature(
      (feature.withContext(this) as FeatureStateBaseHolder).internalGetValue(false),
    );
    if (usage) {
      this._repository.recordUsageEvent(
        usageProvider.createUsageFeature(usage, this.usageAttributes, this.usageUserKey()),
      );
    }
  }

  protected recordRelativeValuesForUser(): void {
    this.recordUsageEvent(this._repository.usageProvider.createUsageContextCollectionEvent());
  }

  protected mapRepositoryFeaturesToUsageValues(): Array<FeatureHubUsageValue> {
    return this._repository.serverProvidedFeatureKeys
      .map((k) =>
        FeatureHubUsageValue.fromFeature(
          (
            this._repository.feature(k).withContext(this) as FeatureStateBaseHolder
          ).internalGetValue(false),
        ),
      )
      .filter((s) => s !== undefined);
  }

  public fillEvent(event: UsageEvent): UsageEvent {
    event.userKey = this.usageUserKey();

    if (isUsageFeaturesCollection(event)) {
      event.featureValues = this.mapRepositoryFeaturesToUsageValues();
    }

    if (isUsageFeaturesCollectionContext(event)) {
      event.contextAttributes = this.usageAttributes;
    }

    return event;
  }

  recordUsageEvent(event: UsageEvent): void {
    this._repository.recordUsageEvent(this.fillEvent(event));
  }

  recordNamedUsage(name: string, additionalParams?: Record<string, any>): void {
    this._repository.recordUsageEvent(
      this.fillEvent(
        this._repository.usageProvider.createNamedUsageCollection(name, additionalParams),
      ),
    );
  }

  getContextUsage(): UsageEvent {
    return this.fillEvent(this._repository.usageProvider.createUsageContextCollectionEvent());
  }
}

export class ServerEvalFeatureContext extends BaseClientContext {
  private readonly _edgeServiceSupplier: EdgeServiceSupplier;
  private _config?: FeatureHubConfig;
  private _xHeader: string | undefined;
  private _clientCount = 0;
  private _configClosed = false;
  /** the connection that has been told the context as it is now. Whether it has answered is contextAnswered */
  private _toldEdge: EdgeService | undefined;
  // the one user it is for, and the context last built, which a refused change goes back to
  private _built:
    | { user: string | undefined; attributes: Map<string, ContextAttribute> }
    | undefined;
  // counts the calls to build(), so that each waits for the newest one's features
  private _builds = 0;
  // counts the changes of context, as a listener told of one can make another
  private _changes = 0;
  /** the request for the context as it is now, from when a listener can first be told of the change until it ends */
  private _asking: { ended: Promise<void> } | undefined;
  // each ends the wait of a build()
  private readonly _waiting = new Set<() => void>();
  private readonly newFeatureStateHandler;

  /**
   * The longest that build() waits for the context's features, however they come. They are still used if they
   * arrive later.
   */
  public static featuresTimeoutMs = 10000;

  constructor(
    repository: InternalFeatureRepository,
    edgeServiceSupplier: EdgeServiceSupplier,
    config?: FeatureHubConfig,
  ) {
    super(repository);

    this._edgeServiceSupplier = edgeServiceSupplier;
    this._config = config;

    // a feature has updated its state
    this.newFeatureStateHandler = repository.addPostLoadNewFeatureStateAvailableListener(() => {
      this.recordRelativeValuesForUser();
    });
  }

  addClient(): void {
    this._clientCount += 1;
  }

  removeClient(): boolean {
    this._clientCount -= 1;
    return this._clientCount <= 0;
  }

  /** nothing connects again once the config is closed (featurehub-protocol.yaml transport.one_connection) */
  configClosed(): void {
    this._configClosed = true;
    this.stopWaiting();
  }

  /** its connection was closed, and the next build() makes another, or uses the one that has been made since */
  connectionClosed(): void {
    this._currentEdge = undefined;
    this._toldEdge = undefined;
    this._asking = undefined;
  }

  private stopWaiting(): void {
    [...this._waiting].forEach((done) => done());
  }

  /**
   * Asks for the features of the context as it is now, and waits for them, for up to featuresTimeoutMs. If the
   * context is changed and built again meanwhile, it waits for the newest one's: this one's will never be held.
   *
   * The first call says who the user is, and having no user key is being anonymous.
   *
   * @throws UserChangedError if the user key is another one than the first call's: another user needs a new config.
   * The context goes back to the one last built, and nothing is requested
   */
  async build(): Promise<ClientContext> {
    this.checkUser(); // a closed config is still for its one user
    if (this._configClosed) return this;

    const build = ++this._builds;
    const finished = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this._waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ServerEvalFeatureContext.featuresTimeoutMs);
      this._waiting.add(done);
    });

    void this.fetchFeatures().then(() => {
      if (build === this._builds) this.stopWaiting();
    });

    await finished;
    return this;
  }

  private checkUser(): void {
    const user = this._userKey || undefined;
    if (this._built && this._built.user !== user) {
      this._userKey = this._built.user;
      this._attributes = new Map(this._built.attributes);
      throw new UserChangedError();
    }
    this._built = { user, attributes: new Map(this._attributes) };
  }

  /** the context last built, which says who the one user is; undefined while nobody has */
  get built(): ContextRecord | undefined {
    if (!this._built) return undefined;
    const { user, attributes } = this._built;
    return { ...(user === undefined ? {} : { userkey: user }), ...Object.fromEntries(attributes) };
  }

  /**
   * What was built had no user yet, rather than an anonymous one, so the next build() says who the user is.
   *
   * @internal for the OpenFeature server provider, which starts before any resolution has said
   */
  noUserYet(): void {
    this._built = undefined;
  }

  private async fetchFeatures(): Promise<void> {
    let newHeader: string;
    try {
      newHeader = xFeatureHubHeader(this.attributes);
    } catch (e) {
      // text that is not valid Unicode cannot be encoded
      fhLog.error("the context cannot be sent to FeatureHub", e);
      return;
    }
    // its request is in flight, or is about to be made if a listener told of the change has asked
    if (this._asking && newHeader === this._xHeader) return this._asking.ended;

    let end = () => {};
    const asking = { ended: new Promise<void>((resolve) => (end = resolve)) };
    this._asking = asking;
    const ended = () => {
      if (this._asking === asking) this._asking = undefined;
      end();
    };

    try {
      const attributes = this.attributes;
      let followed: Promise<void> | undefined;

      if (newHeader !== this._xHeader) {
        this._xHeader = newHeader;
        this._toldEdge = undefined;
        const change = ++this._changes;
        this._repository.notReady();
        // a listener told of it has changed the context again, and that change has been asked for
        if (change !== this._changes) return;

        if (this._currentEdge != null && this._currentEdge.requiresReplacementOnHeaderChange()) {
          fhLog.trace(
            "We are changing the contextSha and have to close the existing polling connection.",
          );
          const replaced = this._currentEdge;
          this._currentEdge = undefined;
          replaced.close();
          if (change !== this._changes) return; // as above, by an application's own connection as it closes
        }

        followed = this._repository.contextChanged?.(newHeader);
        if (change !== this._changes) return; // as above, by a store that is told of it
      }

      if (this._currentEdge === undefined) {
        // a listener told of something as it is made may replace it, and has to ask the new one itself
        this._asking = undefined;
        this._currentEdge = this._edgeServiceSupplier();
        if (this._asking !== undefined || newHeader !== this._xHeader) return;
        this._asking = asking;
      }

      const edge = this._currentEdge;
      // the same context again, and its features are here: there is nothing to ask for (featurehub-protocol.yaml
      // polling_transport.context_changed.same_context)
      if (
        edge !== undefined &&
        edge === this._toldEdge &&
        this._repository.contextAnswered === true
      )
        return;

      // before it is asked, as one that brings a full set and then fails has answered
      this._toldEdge = edge;
      const ask = async () => {
        try {
          await edge?.contextChange(newHeader, attributes);
          // a stream is only open by now: its features are still to come
          await this._currentEdge?.awaitFeatures?.();
        } finally {
          // not once the stores have followed, as one of them may be waiting for this context itself
          ended();
        }
      };
      // asked at once, so that an answer for the previous context is not taken for this one's
      await Promise.all([ask(), followed]);
    } catch (e) {
      if (e) {
        fhLog.error("Failed to connect to FeatureHHub Edge to refresh context", e);
      }
    } finally {
      ended();
    }
  }

  close(): void {
    if (this._clientCount <= 1 && this._config !== undefined) {
      fhLog.trace("closing because client count is ", this._clientCount);
      this._config.close(); // tell the config to close us down
      this._repository.removePostLoadNewFeatureStateAvailableListener(this.newFeatureStateHandler);
    } else if (this._currentEdge) {
      fhLog.trace("closing because directly requested close.");
      this._currentEdge.close();
    }
  }

  edgeService(): EdgeService | undefined {
    return this._currentEdge;
  }

  feature(name: string): FeatureStateHolder {
    return this._repository.feature(name);
  }
}

export class ClientEvalFeatureContext extends BaseClientContext {
  private readonly _connection: (() => EdgeService | undefined) | undefined;

  /**
   * @param repository - holds the features
   * @param edgeService - the connection there is
   * @param connection - the connection there is by now, if that one can be replaced; undefined while there is none
   */
  constructor(
    repository: InternalFeatureRepository,
    edgeService: EdgeService,
    connection?: () => EdgeService | undefined,
  ) {
    super(repository);

    this._currentEdge = edgeService;
    this._connection = connection;
  }

  async build(): Promise<ClientContext> {
    this.edgeService()
      .poll()
      ?.then(() => {})
      .catch(() => {}); // in case it hasn't already been initialized

    return this;
  }

  close(): void {
    this.edgeService().close();
  }

  edgeService(): EdgeService {
    this._currentEdge = this._connection?.() ?? this._currentEdge;
    return this._currentEdge!;
  }

  feature(name: string): FeatureStateHolder {
    return this._repository.feature(name).withContext(this);
  }
}
