import { contextSha, type CryptoProvider } from "../context_header";
import type { EdgeService } from "../edge_service";
import {
  configExtraHeaders,
  configHostQuery,
  type FeatureHubConfig,
  fhLog,
  testPollingEnabled,
} from "../feature_hub_config";
import { isStoreSource } from "../feature_set";
import type { InternalFeatureRepository } from "../internal_feature_repository";
import { type FeatureEnvironmentCollection, type FeatureState, SSEResultState } from "../models";
import {
  type FetchRequestOptions,
  type ModifyRequestFunction,
  parseJson,
  SDK_VERSION,
} from "./common";
import {
  connectionFailure,
  type Fetched,
  fetchUrl,
  loggableUrl,
  parseUrl,
  unlessAborted,
} from "./request_url";

export interface PollingService {
  get frequency(): number;

  poll(): Promise<void>;

  stop(): void;
  get stopped(): boolean;

  // the promise returned is a fake promise, it is the responsibility of the outer caller to start the
  // poll again once this attribute header has changed
  attributeHeader(header: string): Promise<void>;

  /** the header given next is a new context's, even if it is the same: what was fetched for it does not count */
  newContext?(): void;

  busy: boolean;

  awaitingFirstPollResult: boolean;

  // FeatureHub answered 236: the environment is stale and nothing more will arrive
  readonly environmentStale: boolean;
}

export type FeaturesFunction = (
  environments: Array<FeatureEnvironmentCollection>,
  source?: string,
) => void;
export type PromiseLikeFunction = (value: void | PromiseLike<void>) => void;
export type RejectLikeFunction = (response?: unknown) => void;

export interface PromiseLikeData {
  resolve: PromiseLikeFunction;
  reject: RejectLikeFunction;
  // the context a caller was waiting for, so a request for an earlier context does not answer it
  contextGeneration?: number;
}

export interface RestOptions {
  timeout?: number;
  active?: boolean;
  modifyRequestFunction?: ModifyRequestFunction;
  // the application's extra headers, fetched for each poll (without any clashing with the SDK's own)
  extraHeaders?: () => Record<string, string>;
}

export type { CryptoProvider };

export class PollingBase implements PollingService {
  protected url: string;
  protected _frequency: number;
  // the interval the application configured, which applies whenever the server sets no pollInterval
  protected readonly _configuredFrequency: number;
  protected _callback: FeaturesFunction;
  protected _stopped = false;
  protected _environmentStale = false;
  protected _header?: string;
  protected _shaHeader: string;
  protected _etag: string | undefined | null;
  // increases on every context change, so a response to a request made for an earlier context is recognised
  protected _contextGeneration = 0;
  // the last context asked for, whose SHA may not be known yet
  private _requestedHeader: string | undefined;
  // while a new context's SHA is worked out; it fails if the SHA cannot be, until the context is asked for again
  private _contextChange: Promise<void> | undefined;
  /** the request in flight */
  private _inFlight: AbortController | undefined;
  protected _busy = false;
  protected _awaitingFirstPollResult = true;
  protected _outstandingPromises: Array<PromiseLikeData> = [];
  /** hashes the x-featurehub header into the contextSha, as lowercase hex */
  protected readonly _hexHash: CryptoProvider;
  private readonly uri: URL;
  private readonly _options: RestOptions;

  protected constructor(
    url: string,
    frequency: number,
    // hashes the x-featurehub header into the contextSha; it MUST return lowercase hex (not base64url)
    hexHash: CryptoProvider,
    options: RestOptions,
    callback: FeaturesFunction,
  ) {
    this.url = url;
    this._frequency = frequency;
    this._configuredFrequency = frequency;
    fhLog.trace(
      `Created polling client with url ${loggableUrl(url)} and frequency ${this._frequency}`,
    );
    this._shaHeader = "0";
    this._callback = callback;
    this._busy = false;
    this._hexHash = hexHash;
    this.uri = parseUrl(this.url);
    this._options = options;
  }

  /**
   * @deprecated the hash is lowercase hex, not base64url, whatever this name says: use `_hexHash`
   */
  protected get _createBase64UrlSafeHash(): CryptoProvider {
    return this._hexHash;
  }

  async attributeHeader(header: string): Promise<void> {
    if (header !== this._requestedHeader) {
      this._requestedHeader = header;
      // an ETag belongs to the context it was fetched for: a 304 for the old context's ETag would leave
      // the repository holding the old context's features
      this._etag = undefined;
      this._contextChange = this.changeContext(header, ++this._contextGeneration);
      // one for the context before, which may never be answered, does not hold up this one's (featurehub-protocol.yaml
      // requests.changed_by_a_listener.in_flight)
      this._inFlight?.abort();
      // whoever is waiting is told, here or in poll()
      this._contextChange.catch(() => {});
    }

    return this._contextChange;
  }

  newContext(): void {
    this._requestedHeader = undefined;
  }

  private async changeContext(header: string, generation: number): Promise<void> {
    try {
      const sha = await contextSha(header, this._hexHash);
      if (generation !== this._contextGeneration) return; // it has changed again

      // together, as a CDN would keep the features of one under the address of the other
      this._header = header;
      this._shaHeader = sha;
      this._contextChange = undefined;
    } catch (e) {
      if (generation === this._contextGeneration) this._requestedHeader = undefined;
      throw e;
    }
  }

  /** waits until the header and its SHA are those of the context there is now */
  private async contextSettled(): Promise<void> {
    while (this._contextChange !== undefined) {
      await this._contextChange;
    }
  }

  public stop(): void {
    this._stopped = true;
    this.rejectOutstanding("stopped");
  }

  public get stopped(): boolean {
    return this._stopped;
  }

  public get frequency(): number {
    return this._frequency;
  }

  /** return true if you want to abort at this point */
  public async preload(_req: FetchRequestOptions, _url: string): Promise<boolean> {
    return false;
  }

  /** return true if you want to abort at this point */
  public async postload(_response: Response): Promise<boolean> {
    return false;
  }

  /** return true if you want to abort the delivery of the features at this point, remaining will continue */
  public async postdecode(_environments: FeatureEnvironmentCollection[]): Promise<boolean> {
    return false;
  }

  public async poll(): Promise<void> {
    if (this._busy) {
      // the request in flight answers this caller too, unless the context changes before it returns
      return new Promise<void>((resolve, reject) => {
        this._outstandingPromises.push({
          resolve: resolve,
          reject: reject,
          contextGeneration: this._contextGeneration,
        });
      });
    }

    if (this._stopped) {
      return new Promise<void>((resolve) => resolve());
    }

    this._busy = true;

    if (this._contextChange !== undefined) {
      try {
        await this.contextSettled();
      } catch (e) {
        this.rejectOutstanding(e);
        throw e;
      }
      if (this._stopped) {
        this.resolveOutstanding();
        return;
      }
    }

    const requestGeneration = this._contextGeneration;
    const controller = new AbortController();
    this._inFlight = controller;
    // nothing here has the URL or the headers, as this is where the errors are thrown
    const request = await this.prepareRequest();
    if (request === undefined) {
      this.resolveOutstanding(requestGeneration);
      return;
    }

    // until the whole answer is here
    const timeoutId = setTimeout(() => controller.abort(), request.timeout);

    try {
      const fetched = await unlessAborted(controller.signal, request.send(controller.signal));
      if ("error" in fetched) throw fetched.error;
      const response = fetched.response;

      if (requestGeneration !== this._contextGeneration) {
        this.superseded(requestGeneration);
        return;
      }

      if (await this.postload(response)) {
        this.resolveOutstanding(requestGeneration);
        return;
      }

      if (!response.ok && response.status !== 304) {
        throw new PollingError(response.status);
      }

      if (response.status === 304) {
        // a 304 has no body, so it leaves the interval as it is
        fhLog.trace("304 - no updates");
        this.resolveOutstanding(requestGeneration);
        return;
      }

      const environments = PollingBase.decodeEnvironments(
        await unlessAborted(controller.signal, response.text()),
      );
      clearTimeout(timeoutId);

      if (requestGeneration !== this._contextGeneration) {
        this.superseded(requestGeneration);
        return;
      }

      this.applyPollInterval(environments);

      // only keep the ETag of a body we decoded (otherwise the server could answer 304 for good)
      this._etag = response.headers.get("etag");

      const abandon = await this.postdecode(environments);
      if (requestGeneration !== this._contextGeneration) {
        this.superseded(requestGeneration);
        return;
      }
      if (!abandon) {
        this._callback(environments);
      }

      if (response.status === 236) {
        this._stopped = true;
        this._environmentStale = true;
        fhLog.warn(
          "[featurehubsdk] FeatureHub says this environment is stale, you will not get any more updates.",
        );
      }
      this.resolveOutstanding(requestGeneration);
    } catch (e) {
      if (requestGeneration !== this._contextGeneration) {
        this.superseded(requestGeneration);
        return;
      }
      this.rejectOutstanding(e, requestGeneration);
      throw e;
    } finally {
      // if this has already been done, it is fine
      clearTimeout(timeoutId);

      this._awaitingFirstPollResult = false;
    }
  }

  /**
   * The request for the context there is now, or undefined if preload() has dealt with it. It is made apart from poll(),
   * which throws, as an error reporter can record the variables of a function that does, and the URL has the API key
   * (featurehub-protocol.yaml featurehub_edge.request_url.in_logs)
   */
  private async prepareRequest(): Promise<
    { timeout: number; send: (signal: AbortSignal) => Promise<Fetched> } | undefined
  > {
    // the application's headers first, so the SDK's own protocol headers win
    const headers: Record<string, string> = { ...(this._options.extraHeaders?.() ?? {}) };
    if (this._header) headers["x-featurehub"] = this._header;
    if (this._etag) headers["if-none-match"] = this._etag;

    // we are not specifying the type as it forces us to bring in one of http or https
    const req: FetchRequestOptions = {
      method: "GET",
      headers: headers,
      protocol: this.uri.protocol,
      host: this.uri.host,
      hostname: this.uri.hostname,
      port: this.uri.port,
      path: this.uri.pathname,
      // featurehub-protocol.yaml featurehub_edge.query_parameters: apiKey..., contextSha, sdk_version
      search: `${this.uri.search}&contextSha=${this._shaHeader}&sdk_version=${SDK_VERSION}`,
      timeout: this._options.timeout || 8000,
    };

    this._options.modifyRequestFunction?.(req);

    // the SDK's own protocol header wins over an application's header of the same name
    if (this._header) {
      req.headers["x-featurehub"] = this._header;
    }

    const url = `${req.protocol}//${req.host}${req.path}${req.search}`;

    if (await this.preload(req, url)) {
      return undefined;
    }

    return {
      timeout: req.timeout || 8000,
      send: (signal) => fetchUrl(fetch, url, { headers: req.headers, signal }),
    };
  }

  /**
   * The context changed while a request was in flight. Whatever it was answered with (features, a rejection, a 236)
   * was for the previous one, so none of it is used: a request for the new one finds out for itself
   * (featurehub-protocol.yaml providers.context_change.requests.superseded).
   */
  private superseded(requestGeneration: number): void {
    fhLog.trace("ignoring the response to a request for an earlier context");
    this.resolveOutstanding(requestGeneration);
  }

  /**
   * Decodes a 200 or 236 body, which FeatureHub always sends as an array of environments, each with an
   * array of features (absent or null meaning none). Anything else came from something between us and Edge
   * (a proxy, a gateway) and is an error, as a network error is: nothing is applied and the next poll retries.
   */
  public static decodeEnvironments(body: string): FeatureEnvironmentCollection[] {
    const decoded = parseJson(body);

    if (!Array.isArray(decoded)) {
      throw new Error("FeatureHub responded with something other than an array of environments");
    }

    return decoded
      .filter((e) => e !== null && e !== undefined)
      .map((e) => {
        if (typeof e !== "object" || Array.isArray(e)) {
          throw new Error("FeatureHub responded with an environment that is not an object");
        }

        const env = e as FeatureEnvironmentCollection;
        if (env.features !== undefined && env.features !== null && !Array.isArray(env.features)) {
          throw new Error(
            "FeatureHub responded with an environment whose features are not an array",
          );
        }

        return { ...env, features: env.features ?? [] };
      });
  }

  /**
   * featurehub-protocol.yaml featurehub_edge.polling.poll_interval: each environment of a 200 or 236 body may
   * carry a pollInterval, in whole seconds. One that is absent, null, not a whole number or below the
   * minimum interval is ignored (not raised); the smallest of the rest replaces the configured interval,
   * shorter or longer. With none left the configured interval applies again, and with a configured interval
   * of 0 (poll once) nothing changes. Cache-Control is never read for this: it is for HTTP caches.
   */
  public applyPollInterval(environments: FeatureEnvironmentCollection[]): void {
    if (this._configuredFrequency === 0) {
      return;
    }

    // test mode uses any pollInterval of at least a second (polling_transport.interval.test_mode)
    const minimumSeconds = testPollingEnabled() ? 1 : PollingBase.minimumIntervalMs / 1000;
    const intervals = environments
      .map((e) => e.pollInterval)
      .filter(
        (seconds): seconds is number =>
          typeof seconds === "number" && Number.isInteger(seconds) && seconds >= minimumSeconds,
      );

    this._frequency =
      intervals.length > 0 ? Math.min(...intervals) * 1000 : this._configuredFrequency;
    fhLog.trace(`polling interval is now ${this._frequency}ms`);
  }

  /**
   * The minimum polling interval: a shorter configured one is a validation error, and a FeatureHub
   * pollInterval below it is ignored.
   *
   * Decision: this is deliberately a public static that an application can change. The protocol says
   * applications must not be able to lower it (featurehub-protocol.yaml polling_transport.interval.minimum);
   * this SDK accepts that deviation, as anyone changing it has chosen to.
   */
  public static minimumIntervalMs = 5000;

  public get busy() {
    return this._busy;
  }

  public get environmentStale(): boolean {
    return this._environmentStale;
  }

  public get awaitingFirstPollResult() {
    return this._awaitingFirstPollResult;
  }

  /**
   * Answers the callers waiting on the request made for requestGeneration. Callers that arrived after the
   * context changed are given a fresh request for the new context instead.
   */
  protected resolveOutstanding(requestGeneration?: number): void {
    const [answered, later] = this.takeOutstanding(requestGeneration);
    answered.forEach((e) => e.resolve());
    this.repollFor(later);
  }

  public rejectOutstanding(result?: unknown, requestGeneration?: number) {
    const [answered, later] = this.takeOutstanding(requestGeneration);
    answered.forEach((e) => e.reject(result));
    this.repollFor(later);
  }

  private takeOutstanding(
    requestGeneration?: number,
  ): [Array<PromiseLikeData>, Array<PromiseLikeData>] {
    const outstanding = this._outstandingPromises;
    this._outstandingPromises = [];
    this._busy = false;

    if (requestGeneration === undefined || this._stopped) {
      return [outstanding, []];
    }

    const isLater = (p: PromiseLikeData) =>
      p.contextGeneration !== undefined && p.contextGeneration !== requestGeneration;

    return [outstanding.filter((p) => !isLater(p)), outstanding.filter(isLater)];
  }

  private repollFor(later: Array<PromiseLikeData>) {
    if (later.length > 0) {
      const next = this.poll();
      later.forEach((p) => next.then(p.resolve, p.reject));
    }
  }
}

/** a poll that FeatureHub (or something in front of it) answered with an HTTP error status */
export class PollingError extends Error {
  public readonly status: number;

  // not the text that came with the status: a proxy can repeat the URL there, with the user's context and the API key
  constructor(status: number) {
    super(`Failed to fetch features: ${status}`, { cause: status });
    this.status = status;
  }
}

/** the HTTP status a poll failed with, whether it was rejected with a PollingError or a bare status */
export function pollingFailureStatus(failure: unknown): number | undefined {
  if (typeof failure === "number") return failure;
  if (failure instanceof PollingError) return failure.status;
  if (failure instanceof Error && typeof failure.cause === "number") return failure.cause;
  return undefined;
}

export type PollingClientProvider = (
  options: RestOptions,
  url: string,
  frequency: number,
  callback: FeaturesFunction,
) => PollingService;

export class FeatureHubPollingClient implements EdgeService {
  private _frequency: number;
  // 0 means poll once and stop, in both modes (a pollInterval never changes that)
  private readonly _configuredFrequency: number;
  private readonly _url: string;
  private _repository: InternalFeatureRepository;
  private _pollingService: PollingService | undefined;
  private readonly _options: RestOptions;
  private _startable: boolean;
  private readonly _config: FeatureHubConfig;
  private _xHeader: string | undefined;
  // the features of the context in _xHeader have arrived
  private _contextHeld = false;
  private _answered = false;
  // counts the changes of context
  private _contextChanges = 0;
  // how many there had been when it was closed
  private _closedAtChange: number | undefined;
  // the request for them
  private _contextRequest: Promise<void> | undefined;
  private _currentTimer: ReturnType<typeof setTimeout> | undefined;
  // the caller of a failed poll, which the next poll answers, whoever asks for it
  private _awaitingRetry: { resolve: () => void; reject: RejectLikeFunction } | undefined;
  private _whenPollingCacheExpires: number;
  private _closed = false;
  // closed, and there is another connection in its place
  private _replaced = false;

  public static pollingClientProvider: PollingClientProvider;

  constructor(
    repository: InternalFeatureRepository,
    config: FeatureHubConfig,
    frequency: number,
    options: RestOptions = {},
  ) {
    this._startable = true;
    this._frequency = frequency;
    this._configuredFrequency = frequency;
    this._repository = repository;
    this._options = options;
    if (this._options.active === undefined) {
      this._options.active = true;
    }
    this._options.extraHeaders = () => configExtraHeaders(config);
    this._config = config;
    // a host's own query string comes first, then apiKey for each key in order
    // (featurehub-protocol.yaml featurehub_edge.query_parameters)
    this._url =
      config.getHost() +
      "features?" +
      [
        configHostQuery(config),
        ...config.getApiKeys().map((e) => "apiKey=" + encodeURIComponent(e)),
      ]
        .filter((p) => p.length > 0)
        .join("&");

    this._whenPollingCacheExpires = Date.now() - 100;
  }

  private newService(frequency: number, callback: FeaturesFunction): PollingService {
    try {
      return FeatureHubPollingClient.pollingClientProvider(
        this._options,
        this._url,
        frequency,
        callback,
      );
    } catch (e) {
      throw connectionFailure(this._url, e);
    }
  }

  private _initService(): void {
    if (this._pollingService === undefined && this._startable) {
      this._pollingService = this.newService(
        this._frequency,
        // one that was closed with a request in flight: it is still used, until the context changes
        (e, source) => {
          if (this._replaced) return;
          if (this._pollingService === service || this._closedAtChange === this._contextChanges) {
            this.response(e, source);
          }
        },
      );
      const service = this._pollingService;

      fhLog.trace(`featurehub: initialized polling client to ${loggableUrl(this._url)}`);
    }
  }

  public async contextChange(header: string): Promise<void> {
    if (this._config.clientEvaluated()) return;

    // a listener told of a change put the context back as it was, so the one in between was never asked for, but the
    // repository awaits the features again (featurehub-protocol.yaml requests.changed_by_a_listener)
    const changedBack = this._contextHeld && this._repository.contextAnswered === false;
    if (changedBack) this._pollingService?.newContext?.();

    if (this._xHeader !== header || changedBack) {
      this._xHeader = header;
      this._contextChanges++;
      this._contextHeld = false;
      this._contextRequest = undefined;
    }

    // featurehub-protocol.yaml polling_transport.context_changed.same_context: asked again for the same context, wait
    // for the request being made, and make another if it failed
    if (this._contextHeld) return;

    if (this._contextRequest === undefined) {
      const request = this.fetchContext(header).finally(() => {
        if (this._contextRequest === request) this._contextRequest = undefined;
      });
      this._contextRequest = request;
    }

    return this._contextRequest;
  }

  private async fetchContext(header: string): Promise<void> {
    const change = this._contextChanges;
    if (this._closed) {
      return this.fetchOnceWhileClosed(header);
    }

    this._initService();

    if (this._pollingService) {
      await this._pollingService.attributeHeader(header);
    }

    await new Promise<void>((resolve, reject) => {
      this._pollFunc(resolve, reject);
    });

    if (!this._closed && change === this._contextChanges) this._contextHeld = true;
  }

  /**
   * featurehub-protocol.yaml polling_transport.context_changed: a context change on a closed transport makes
   * that one request, so the new context's features arrive, and stays closed. Once the connection has failed
   * or the environment is stale nothing can be fetched, so it makes no request at all.
   */
  private async fetchOnceWhileClosed(header: string): Promise<void> {
    if (
      !this._startable ||
      this._config.isClosed === true ||
      this._repository.connectionFailed === true ||
      this._repository.environmentStale === true
    ) {
      return;
    }

    // another change makes a request of its own, and nothing this one brings counts
    const change = this._contextChanges;
    const superseded = () => this._replaced || change !== this._contextChanges;
    const service = this.newService(0, (e, source) => {
      if (!superseded()) this.response(e, source);
    });

    try {
      await service.attributeHeader(header);
      await service.poll();

      if (service.environmentStale === true && !superseded()) {
        this._repository.markEnvironmentStale();
      }
    } catch (failure) {
      if (superseded()) return;
      const status = pollingFailureStatus(failure);
      if (status !== undefined && status >= 400 && status < 500) {
        fhLog.error(`FeatureHub rejected the request (${status}).`);
        this._startable = false;
        this._repository.notify(SSEResultState.Failure, null, "polling-service");
      }
    } finally {
      service.stop();
    }
  }

  private _cancelTimer() {
    // stop the timeout if one is going on
    if (this._currentTimer) {
      clearTimeout(this._currentTimer);
      this._currentTimer = undefined;
    }
  }

  public clientEvaluated(): boolean {
    return this._config.clientEvaluated();
  }

  public requiresReplacementOnHeaderChange(): boolean {
    return false;
  }

  public close(): void {
    this.stop();
  }

  public replaced(): void {
    this._replaced = true;
  }

  private stop() {
    fhLog.trace("polling stopping");
    this._closed = true;
    this._closedAtChange = this._contextChanges;
    this._cancelTimer();

    // stop the polling service and clear it
    this._pollingService?.stop();
    this._pollingService = undefined;

    // there will be no next poll
    const waiting = this._awaitingRetry;
    this._awaitingRetry = undefined;
    waiting?.resolve();
  }

  public poll(fromUsage?: boolean): Promise<void> {
    const isFromUsage = fromUsage || false;

    // we are active but the poll request came from usage and there is already a timer or there is no actual polling service or its busy
    // we are active polling and someone has already requested a poll and the timer is going OR
    // we are passive polling and the cache hasn't expired yet
    // or its from usage, we are passive polling and the polling service is already doing something
    if (
      (this._options.active && isFromUsage && (this._currentTimer || this._pollingService?.busy)) ||
      (!this._options.active && this._whenPollingCacheExpires > Date.now()) ||
      (isFromUsage && !this._options.active && this._pollingService?.busy)
    ) {
      return new Promise<void>((resolve) => resolve());
    }

    if (!this._options.active && this._whenPollingCacheExpires < Date.now()) {
      fhLog.trace(`cache has expired, allowing call ${isFromUsage}`);
    }

    // if we can't start because the server has told us we aren't allowed to
    if (!this._startable) {
      return new Promise<void>((_, reject) => reject());
    }

    // go create a polling service if we don't have one already
    this._initService();

    return new Promise<void>((resolve, reject) => {
      const forcePoll = this._options.active || this._whenPollingCacheExpires < Date.now();

      if (forcePoll) {
        this._pollFunc(resolve, reject);
      } else {
        resolve();
      }
    });
  }

  /** FeatureHub has sent features: not those the browser keeps, which are brought before they are asked for */
  public get answered(): boolean {
    return this._answered;
  }

  public pollAgain(): Promise<void> {
    // with an interval of 0, passive polling's never does once it has polled
    this._whenPollingCacheExpires = Date.now() - 100;
    return this.poll();
  }

  public get canStart() {
    return this._startable;
  }

  public get pollingFrequency(): undefined | number {
    return this._pollingService?.frequency;
  }

  public get isTimerSet(): boolean {
    return this._currentTimer !== undefined;
  }

  public get nextCacheExpiry(): undefined | number {
    return this._options.active ? undefined : this._whenPollingCacheExpires;
  }

  public get active(): boolean {
    return this._pollingService?.busy || this._currentTimer !== undefined;
  }

  public get awaitingFirstSuccess(): boolean {
    return this._pollingService?.awaitingFirstPollResult || false;
  }

  private _pollFunc(resolveCaller?: () => void, rejectCaller?: RejectLikeFunction) {
    const waiting = this._awaitingRetry;
    this._awaitingRetry = undefined;
    const resolve = () => {
      waiting?.resolve();
      resolveCaller?.();
    };
    const reject = (reason?: unknown) => {
      waiting?.reject(reason);
      rejectCaller?.(reason);
    };

    if (this._closed) {
      resolve();
      return;
    }

    // only be true for active polling
    this._cancelTimer();

    // we will only call readyNextPoll if this was the FIRST poll being requested, the polling service
    // can stack up callers and call them all back and we don't want readyNextPoll being triggered multiple times
    const pollingBusy = this._pollingService?.busy || false;
    const service = this._pollingService;
    const change = this._contextChanges;

    this._pollingService!.poll()
      .then(() => {
        fhLog.trace("poll successful");

        if (this._pollingService?.environmentStale === true) {
          // the features of the 236 have been applied: nothing more will arrive
          this._repository.markEnvironmentStale();
        }

        // set the next one going before we resolve as otherwise the test will fail
        if (!pollingBusy) {
          this._readyNextPoll();
        }
        fhLog.trace("next polled finished");
        resolve();
      })
      .catch((failure) => {
        fhLog.trace("poll failed", failure);
        const status = pollingFailureStatus(failure);
        if (
          this._replaced ||
          (service !== this._pollingService && change !== this._contextChanges)
        ) {
          // closed with the request in flight, and replaced, or the context has changed, since
          resolve();
          return;
        }
        // every 4xx (429 included) means the key or environment is rejected: it will never succeed
        if (status !== undefined && status >= 400 && status < 500) {
          fhLog.error(`FeatureHub rejected the request (${status}), stopping polling.`);

          this._repository.notify(SSEResultState.Failure, null, "polling-service");
          this._startable = false;

          this.stop();

          reject(status);
        } else {
          if (!pollingBusy) {
            this._readyNextPoll(resolve, reject, failure);
          } else {
            // this caller waited behind another request, whose caller schedules the next poll: it is told of
            // the failure here, as otherwise it would wait for ever (a context change's build(), say)
            reject(failure);
          }

          if (status == 503) {
            fhLog.log("The backend is not ready, waiting for the next poll.");
          }
        }
      });
  }

  /**
   * Schedules the next poll. After a failed poll the caller waiting on it (resolve/reject) is handed to the
   * next poll; if there is none (an interval of 0, passive polling, or no more polls), the caller is told it
   * failed, rather than waiting for ever.
   */
  private _readyNextPoll(resolve?: () => void, reject?: RejectLikeFunction, failure?: unknown) {
    if (this._closed) {
      reject?.(failure);
      return;
    }

    const frequency =
      this._configuredFrequency === 0 ? 0 : this._pollingService?.frequency || this._frequency;

    if (this._pollingService?.stopped === true) {
      // FeatureHub has told us the environment will not change again (a 236)
      fhLog.trace("polling service has stopped, no further polls");
    } else if (frequency > 0 && this._options.active) {
      // in case we got a 404, and it was shut down
      fhLog.trace("starting timer for poll", frequency);
      this._awaitingRetry = resolve && reject ? { resolve, reject } : undefined;
      this._currentTimer = setTimeout(() => this._pollFunc(), frequency);
    } else if (this._options.active) {
      fhLog.trace(
        `no polling service or 0 frequency, stopping polling. defined? ${this._pollingService} frequency: ${frequency}`,
      );
    } else {
      // passive polling: with an interval of 0 we polled once, and the cache never expires
      this._whenPollingCacheExpires =
        frequency === 0 ? Number.POSITIVE_INFINITY : Date.now() + frequency;
      fhLog.trace(`passive polling means cache will expire in ${frequency}ms`);
    }

    if (this._currentTimer === undefined) {
      reject?.(failure);
    }

    this._frequency = frequency;
  }

  private response(environments: Array<FeatureEnvironmentCollection>, source?: string): void {
    // the features of every environment together are one full set (an empty list of environments is a
    // set with no features in it)
    const features = new Array<FeatureState>();

    environments.forEach((e) => {
      (e.features ?? []).forEach((f) => {
        // set the environment id so each feature knows which environment it comes from
        f.environmentId = e.id;
        features.push(f);
      });
    });

    // a response for an earlier context never gets here
    this._contextHeld = true;
    if (!isStoreSource(source ?? "")) this._answered = true;
    this._repository.notify(SSEResultState.Features, features, "polling-service");
  }
}
