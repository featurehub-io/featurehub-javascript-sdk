import { fhLog } from "../feature_hub_config";
import type { FeatureStateUpdate } from "../models";
import type { FetchRequestOptions } from "./common";
import type { RestOptions } from "./polling_sdk";
import { connectionFailure, parseUrl } from "./request_url";
import type { FeatureUpdatePostManager } from "./test_sdk";

export class FeaturePostUpdater implements FeatureUpdatePostManager {
  async post(url: string, update: FeatureStateUpdate, opt?: RestOptions): Promise<boolean> {
    const options = opt || {};
    let loc: URL;
    try {
      loc = parseUrl(url);
    } catch (e) {
      return Promise.reject(connectionFailure(url, e));
    }
    const headers: Record<string, string> = {
      ...Object.fromEntries(
        Object.entries(options.extraHeaders?.() ?? {}).filter(
          ([name]) => name.toLowerCase() !== "content-type",
        ),
      ),
      "content-type": "application/json",
    };

    const req: FetchRequestOptions = {
      method: "PUT",
      headers: headers,
      protocol: loc.protocol,
      host: loc.host,
      hostname: loc.hostname,
      port: loc.port,
      path: loc.pathname,
      search: loc.search,
      timeout: options.timeout || 3000,
    };

    options.modifyRequestFunction?.(req);

    // Extract any modified headers back
    Object.assign(headers, req.headers);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), req.timeout || 3000);

    // not where to, nor the headers: they have the API key and the application's own secrets
    fhLog.trace("FeatureUpdater", req.method, update);

    try {
      const _url = `${req.protocol}//${req.host}${req.path}${req.search}`;

      const response = await fetch(_url, {
        method: req.method,
        headers: req.headers,
        body: JSON.stringify(update),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (response.status < 200 || response.status >= 300) {
        fhLog.trace(`update result -> error ${response.status}`);
        return false;
      }

      fhLog.trace(`update result -> ${response.status}`);
      return response.ok;
    } catch (e) {
      // the error can have the URL in it, whose path has the API key
      fhLog.trace(`update result -> error ${(e as Error | undefined)?.name}`);
      return false;
    }
  }
}
