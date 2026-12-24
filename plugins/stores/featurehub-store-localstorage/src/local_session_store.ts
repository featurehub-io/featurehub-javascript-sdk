import {
  contextSha,
  type FeatureHubConfig,
  FeatureHubEventSourceClient,
  type FeatureState,
  FeatureStateBaseHolder,
  fhLog,
  type InternalFeatureRepository,
  type RawUpdateFeatureListener,
  readStoredFeatures,
  Readyness,
  SSEResultState,
} from "featurehub-javascript-core-sdk";

const LOCAL_SESSION_SOURCE = "local-session-store";

const byId = (features: FeatureState[]): Record<string, FeatureState> =>
  Object.fromEntries(features.map((f) => [f.id, f]));

export class LocalSessionStore implements RawUpdateFeatureListener {
  private readonly _config: FeatureHubConfig;
  private readonly _storage: Storage;
  /** undefined until the context is known, when the features are evaluated for one: each has an item of its own */
  private _storageKey: string | undefined;
  private _contextChanges = 0;
  /** by id; undefined until there is a full set, as a lone update would be taken for one when it is loaded */
  private _store: Record<string, FeatureState> | undefined;

  constructor(config: FeatureHubConfig, storage?: Storage) {
    this._config = config;
    this._storage = storage ?? sessionStorage;
    this._storageKey = config.sendsContext ? undefined : config.featureUrl();
    config.repository().registerRawUpdateFeatureListener(this);
    if (this._storageKey !== undefined) this._init(this._storageKey);
  }

  /**
   * The features FeatureHub evaluates for a context are that context's alone (feature-store.yaml
   * local_storage_store), so they are only given back to it.
   */
  async contextChanged(header: string): Promise<void> {
    if (!this._config.sendsContext) return;

    const change = ++this._contextChanges;
    // the updates the repository had before the change are still on their way here, and belong to the context before
    await Promise.resolve();
    if (change !== this._contextChanges) return;
    this._storageKey = undefined;
    this._store = undefined;

    let sha: string;
    try {
      sha = await contextSha(header, FeatureHubEventSourceClient.contextHash);
    } catch (e) {
      fhLog.error("LocalSessionStore: cannot tell contexts apart, so nothing is stored", e);
      return;
    }
    if (change !== this._contextChanges) return; // it has changed again

    this._storageKey = `${this._config.featureUrl()}?contextSha=${sha}`;
    const readiness = this._config.repository().readyness;
    if (this._store === undefined && readiness === Readyness.NotReady) {
      // only to start with: after that the application waits for a new context's features
      this._init(this._storageKey);
    } else {
      // the store was made once the context had its features
      if (readiness === Readyness.Ready) this._store ??= this._held();
      this._persist();
    }
  }

  /** the features the repository holds */
  private _held(): Record<string, FeatureState> {
    const repository = this._config.repository();
    return byId(
      repository.featureKeys.flatMap((key) => {
        const holder = repository.feature(key);
        const held =
          holder instanceof FeatureStateBaseHolder ? holder.getFeatureState() : undefined;
        return held ? [held] : [];
      }),
    );
  }

  private _init(key: string): void {
    const raw = this._storage.getItem(key);
    if (raw) {
      try {
        const features = readStoredFeatures(Object.values(JSON.parse(raw) as object));
        if (!features) return;
        this._store = byId(features);
        (this._config.repository() as InternalFeatureRepository).notify(
          SSEResultState.Features,
          features,
          LOCAL_SESSION_SOURCE,
        );
      } catch {
        // ignore malformed data
      }
    }
  }

  private _persist(): void {
    if (this._storageKey === undefined || this._store === undefined) return;
    this._storage.setItem(this._storageKey, JSON.stringify(this._store));
  }

  get connected(): boolean {
    return true;
  }

  deleteFeature(_feature: FeatureState, _source: string): void {
    // no-op: the store is corrected on the next processUpdates call
  }

  processUpdates(features: Array<FeatureState>, source: string): void {
    if (source === LOCAL_SESSION_SOURCE) return;
    this._store = byId(features);
    this._persist();
  }

  processUpdate(feature: FeatureState, source: string): void {
    if (source === LOCAL_SESSION_SOURCE) return;
    // the next full set has it
    if (this._store === undefined) return;
    // a late update, from before a rename say, which the repository has not applied either
    if ((this._store[feature.id]?.version ?? -1) > (feature.version ?? -1)) return;
    this._store[feature.id] = feature;
    this._persist();
  }

  configChanged(): void {
    if (this._config.sendsContext) return; // see contextChanged
    const newKey = this._config.featureUrl();
    if (newKey !== this._storageKey) {
      this._storageKey = newKey;
      this._store = undefined;
      this._init(newKey);
    }
  }

  close(): void {}
}
