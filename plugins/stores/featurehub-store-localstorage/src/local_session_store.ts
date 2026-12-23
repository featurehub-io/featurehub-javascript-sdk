import {
  contextSha,
  type FeatureHubConfig,
  FeatureHubEventSourceClient,
  type FeatureState,
  fhLog,
  type InternalFeatureRepository,
  type RawUpdateFeatureListener,
  Readyness,
  SSEResultState,
} from "featurehub-javascript-core-sdk";

const LOCAL_SESSION_SOURCE = "local-session-store";

export class LocalSessionStore implements RawUpdateFeatureListener {
  private readonly _config: FeatureHubConfig;
  private readonly _storage: Storage;
  /** undefined until the context is known, when the features are evaluated for one: each has an item of its own */
  private _storageKey: string | undefined;
  private _contextHeader: string | undefined;
  /** the features FeatureHub has sent, rather than those loaded from storage */
  private _received = false;
  private _store: Record<string, FeatureState> = {};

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

    this._contextHeader = header;
    this._storageKey = undefined;
    this._store = {};
    this._received = false;

    let sha: string;
    try {
      sha = await contextSha(header, FeatureHubEventSourceClient.contextHash);
    } catch (e) {
      fhLog.error("LocalSessionStore: cannot tell contexts apart, so nothing is stored", e);
      return;
    }
    if (this._contextHeader !== header) return; // it has changed again

    this._storageKey = `${this._config.featureUrl()}?contextSha=${sha}`;
    if (this._received) {
      this._persist();
    } else if (this._config.repository().readyness === Readyness.NotReady) {
      // only to start with: after that the application waits for a new context's features
      this._init(this._storageKey);
    }
  }

  private _init(key: string): void {
    const raw = this._storage.getItem(key);
    if (raw) {
      try {
        const stored = JSON.parse(raw) as Record<string, FeatureState>;
        this._store = stored;
        (this._config.repository() as InternalFeatureRepository).notify(
          SSEResultState.Features,
          Object.values(stored),
          LOCAL_SESSION_SOURCE,
        );
      } catch {
        // ignore malformed data
      }
    }
  }

  private _persist(): void {
    if (this._storageKey === undefined) return;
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
    this._store = Object.fromEntries(features.map((f) => [f.id, f]));
    this._received = true;
    this._persist();
  }

  processUpdate(feature: FeatureState, source: string): void {
    if (source === LOCAL_SESSION_SOURCE) return;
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
      this._store = {};
      this._init(newKey);
    }
  }

  close(): void {}
}
