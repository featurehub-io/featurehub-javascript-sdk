import { configExtraHeaders, configHostQuery, type FeatureHubConfig } from "../feature_hub_config";
import type { FeatureStateUpdate } from "../models";
import type { RestOptions } from "./polling_sdk";
import { FeaturePostUpdater } from "./updater";

export interface FeatureUpdatePostManager {
  post(url: string, update: FeatureStateUpdate, options?: RestOptions): Promise<boolean>;
}

export type FeatureUpdaterProvider = () => FeatureUpdatePostManager;

export class FeatureUpdater {
  private readonly _config: FeatureHubConfig;
  public readonly manager: FeatureUpdatePostManager;

  private _defaultOptions: RestOptions = {};

  public static featureUpdaterProvider: FeatureUpdaterProvider = () => new FeaturePostUpdater();

  constructor(config: FeatureHubConfig) {
    this._config = config;
    this.manager = FeatureUpdater.featureUpdaterProvider();
  }

  public updateKey(
    key: string,
    update: FeatureStateUpdate,
    options?: RestOptions,
  ): Promise<boolean> {
    const opt: RestOptions = {
      extraHeaders: () => configExtraHeaders(this._config),
      ...this._defaultOptions,
      ...options,
    };
    // a host's own query string goes after the path (featurehub-protocol.yaml feature_updates.request.url)
    const query = configHostQuery(this._config);
    const url = `${this._config.url()}/${encodeURIComponent(key)}${query ? "?" + query : ""}`;
    return this.manager.post(url, update, opt);
  }

  public set defaultOptions(opt: RestOptions) {
    this._defaultOptions = opt;
  }
}
