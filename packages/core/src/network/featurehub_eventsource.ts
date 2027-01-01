/* eslint-disable */
import type { EdgeService } from "../edge_service";
import { parseJson, SDK_VERSION } from "./common";
import {
  configExtraHeaders,
  configHostQuery,
  type FeatureHubConfig,
  fhLog,
} from "../feature_hub_config";
import { Readyness } from "../featurehub_repository";
import type { InternalFeatureRepository } from "../internal_feature_repository";
import { type FeatureState, SSEResultState } from "../models";
import { contextSha, type CryptoProvider, webCryptoHexHash } from "../context_header";
import {
  connectionFailure,
  encodeQueryComponent,
  loggableUrl,
  checkRequestUrl,
} from "./request_url";

export declare class EventSource {
  static readonly CLOSED: number;
  static readonly CONNECTING: number;
  static readonly OPEN: number;

  readonly CLOSED: number;
  readonly CONNECTING: number;
  readonly OPEN: number;
  readonly url: string;
  readonly readyState: number;
  readonly withCredentials: boolean;

  onopen?: ((evt: Event) => void) | null;
  onmessage?: ((evt: MessageEvent) => void) | null;
  onerror?: ((evt: Event) => void) | null;

  constructor(url: string, eventSourceInitDict?: EventSource.EventSourceInitDict);

  // the DOM's EventListener, written out so that compiling this needs no DOM lib (Node has Event)
  addEventListener(
    type: string,
    listener: ((evt: Event) => void) | { handleEvent(evt: Event): void },
  ): void;
  dispatchEvent(evt: Event): boolean;
  removeEventListener(
    type: string,
    listener?: ((evt: Event) => void) | { handleEvent(evt: Event): void },
  ): void;
  close(): void;
}

export declare namespace EventSource {
  enum ReadyState {
    CONNECTING = 0,
    OPEN = 1,
    CLOSED = 2,
  }

  interface EventSourceInitDict {
    withCredentials?: boolean;
    // eslint-disable-next-line @typescript-eslint/ban-types
    headers?: object;
    proxy?: string;
    // eslint-disable-next-line @typescript-eslint/ban-types
    https?: object;
    rejectUnauthorized?: boolean;
  }
}

export type EventSourceProvider = (
  url: string,
  eventSourceInitDict?: EventSource.EventSourceInitDict,
) => EventSource;

/**
 * How long to wait before reconnecting after a streaming connection fails (featurehub-protocol.yaml
 * featurehub_edge.streaming.connection_errors): delay = base * backoffMultiplier^(failures - 1), capped at
 * maxDelayMs. Used where the SDK makes the reconnections itself (Node); a browser's EventSource reconnects
 * by itself.
 */
export interface SseReconnectPolicy {
  /** the base delay after a network error, a dropped stream or a response that is not an event stream */
  networkErrorDelayMs: number;
  /** the base delay after a 5xx (or 1xx/3xx) response */
  serverErrorDelayMs: number;
  backoffMultiplier: number;
  maxDelayMs: number;
  /** how many times to reconnect after consecutive failed connections before stopping for good; undefined never stops */
  maxAttempts?: number;
}

/** no reconnection is ever scheduled sooner than this */
export const minimumReconnectDelayMs = 100;

const EVENT_SOURCE_CLOSED = 2;

export class FeatureHubEventSourceClient implements EdgeService {
  private eventSource: EventSource | undefined;
  private readonly _config: FeatureHubConfig;
  private readonly _repository: InternalFeatureRepository;
  private _header: string | undefined;
  private _contextSha = "0";
  // counts the changes of context, and closing, so that a SHA which arrives too late is recognised
  private _contextChanges = 0;
  // the context has changed, but its SHA is not known yet: connecting now would send the previous context
  private _contextChanging = false;
  // the change of context in progress, and what it is to
  private _change: { header: string; connected: Promise<void> } | undefined;
  // FeatureHub has said this environment will never change again (edge.stale): we never reconnect
  private _environmentStale = false;
  private _stopped: boolean = false;
  // the connection has failed for good (a 4xx, a failure event, a browser EventSource closing, or no attempts left)
  private _failed = false;
  // consecutive failed connections, reset by a FeatureHub event on a connection that lasts past the threshold
  private _failures = 0;
  private _reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  // the id of the last event received, sent as Last-Event-ID when we reconnect (for this context only)
  private _lastEventId: string | undefined;
  // an event's features could not be read, or the context has changed: no id is kept until a full set arrives
  private _needsFullSet = false;
  private _byeReceived = false;
  // an event before the short-connection threshold earns a reset of the failures, made once it passes
  private _resetDue = false;
  private _thresholdTimer: ReturnType<typeof setTimeout> | undefined;
  private _shortConnections = 0;
  private _shortConnectionsWarned = false;
  // the wait for the context's features, shared by everyone waiting, and what ends it
  private _awaiting: { promise: Promise<void>; done: () => void } | undefined;

  public static reconnectPolicy: SseReconnectPolicy = {
    networkErrorDelayMs: 3000,
    serverErrorDelayMs: 30000,
    backoffMultiplier: 2,
    maxDelayMs: 5 * 60 * 1000,
  };

  /**
   * True where the SDK makes every reconnection itself (Node), so it can send Last-Event-ID and back off;
   * false where the EventSource reconnects by itself (a browser, which sends Last-Event-ID for us).
   */
  public static sdkManagesReconnection = false;

  /**
   * A connection that ends sooner than this after its request did not come from Edge working normally
   * (featurehub-protocol.yaml featurehub_edge.streaming.last_event_id.short_connections).
   *
   * Decision: this is deliberately a public static that an application can change. The protocol says only
   * the SDK's own tests may lower it; this SDK accepts that deviation, as anyone changing it has chosen to.
   */
  public static shortConnectionThresholdMs = 10000;

  /**
   * Hashes the x-featurehub header into the contextSha, as lowercase hex. The Web Crypto API by default; a
   * platform package replaces it with its own (the browser SDK's also works where crypto.subtle is missing).
   */
  public static contextHash: CryptoProvider = webCryptoHexHash;

  public static eventSourceProvider: EventSourceProvider = (url, dict) => {
    // a browser EventSource cannot send headers, so the context goes in the query string, after the
    // contextSha and sdk_version (featurehub-protocol.yaml featurehub_edge.query_parameters)
    const realUrl =
      dict?.headers && "x-featurehub" in dict.headers && dict.headers["x-featurehub"]
        ? url +
          (url.includes("?") ? "&" : "?") +
          "xfeaturehub=" +
          encodeQueryComponent(dict.headers["x-featurehub"] as string)
        : url;
    return new EventSource(realUrl, dict);
  };

  constructor(config: FeatureHubConfig, repository: InternalFeatureRepository) {
    this._config = config;
    this._repository = repository;
  }

  public get stopped(): boolean {
    return this._stopped;
  }

  public get lastEventId(): string | undefined {
    return this._lastEventId;
  }

  init() {
    // once this environment is stale, the connection has failed for good or the config is closed, we never connect again
    if (this._environmentStale || this._failed || this._config.isClosed === true) {
      return;
    }
    if (this._contextChanging) return; // contextChange connects

    // the application's headers first, so the SDK's own protocol headers win
    const headers: Record<string, string> = configExtraHeaders(this._config);
    if (!FeatureHubEventSourceClient.sdkManagesReconnection && Object.keys(headers).length > 0) {
      this.warnHeadersNotSent();
    }
    if (this._header) {
      headers["x-featurehub"] = this._header;
    }
    if (FeatureHubEventSourceClient.sdkManagesReconnection && this._lastEventId !== undefined) {
      // Edge then sends nothing that we already have
      headers["Last-Event-ID"] = this._lastEventId;
    }

    const options: EventSource.EventSourceInitDict = {};
    if (Object.keys(headers).length > 0) {
      options.headers = headers;
    }

    const opened = this.open(options);
    if ("error" in opened) throw opened.error;
    const eventSource = opened.eventSource;
    this.eventSource = eventSource;

    for (const name of [
      SSEResultState.Features,
      SSEResultState.Feature,
      SSEResultState.DeleteFeature,
      SSEResultState.Bye,
      SSEResultState.Failure,
      SSEResultState.Ack,
      SSEResultState.Config,
    ]) {
      const fName = name.toString();
      eventSource.addEventListener(fName, (e) => {
        // closed, and it may have been for an earlier context: nothing it still brings counts
        if (this.eventSource !== eventSource) return;
        try {
          // as the SSE standard's last event ID: an event with no id (Edge's bye) leaves it as it was
          const id = (e as MessageEvent).lastEventId;
          const holdsFeatures =
            fName === SSEResultState.Features ||
            fName === SSEResultState.Feature ||
            fName === SSEResultState.DeleteFeature;
          if (!holdsFeatures) this.received(id);

          if (fName === SSEResultState.Failure) {
            // FeatureHub will never give us features on this connection
            this.permanentFailure("FeatureHub sent a failure event");
            return;
          }

          // any other FeatureHub event shows the connection works
          this.connectionWorks();
          if (fName === SSEResultState.Bye) {
            this._byeReceived = true;
          }

          // every ack is ignored, whatever its data, and is never decoded: Edge's heartbeat is an ack whose
          // data is a JSON string ("❤️"), not an object (featurehub-protocol.yaml featurehub_edge.streaming.heartbeat)
          if (fName === SSEResultState.Ack) {
            return;
          }

          const data = holdsFeatures
            ? this.readFeatures(fName, (e as MessageEvent).data)
            : parseJson((e as any).data);
          if (holdsFeatures) this.received(id);

          if (fName === SSEResultState.Config) {
            this.processConfig(data);
          } else {
            // ensure the environment id is set as its required in usage
            const envId = this._config.environmentId;

            if (fName === SSEResultState.Features) {
              (data as Array<FeatureState>).forEach((fs) => (fs.environmentId = envId));
            } else if (fName === SSEResultState.Feature || fName === SSEResultState.DeleteFeature) {
              (data as FeatureState).environmentId = envId;
            }

            this._repository.notify(name, data, "streaming-service");
          }
        } catch (e) {
          fhLog.error("SSE: Failed to understand result", e);
        }
      });
    }

    eventSource.onerror = (e: Event) => {
      if (this.eventSource === eventSource) this.connectionError(e);
    };
  }

  /**
   * Opens the stream. It is apart from init(), which throws, as an error reporter can record the variables of a function
   * that does, and the URL has the API key (featurehub-protocol.yaml featurehub_edge.request_url.in_logs)
   */
  private open(
    options: EventSource.EventSourceInitDict,
  ): { eventSource: EventSource } | { error: unknown } {
    // a host's own query string comes first (featurehub-protocol.yaml featurehub_edge.query_parameters)
    const hostQuery = configHostQuery(this._config);
    const url =
      `${this._config.url()}?${hostQuery ? hostQuery + "&" : ""}` +
      `contextSha=${this._contextSha}&sdk_version=${SDK_VERSION}`;

    // the path ends with the API key
    fhLog.trace("listening at ", loggableUrl(url));

    this.connectionStarted();
    try {
      checkRequestUrl(url);
      return { eventSource: FeatureHubEventSourceClient.eventSourceProvider(url, options) };
    } catch (e) {
      return { error: connectionFailure(url, e) };
    }
  }

  private received(id: unknown) {
    if (!this._needsFullSet && typeof id === "string" && id.length > 0) {
      this._lastEventId = id;
    }
  }

  /**
   * featurehub-protocol.yaml featurehub_edge.streaming.last_event_id.unreadable_events: sending the id of an event
   * that could not be read, or of a later one, would tell Edge that we have its change, so it would not come again.
   */
  private readFeatures(name: string, text: string): unknown {
    try {
      const data = parseJson(text);
      const isObject = (value: unknown) =>
        typeof value === "object" && value !== null && !Array.isArray(value);
      if (
        name === SSEResultState.Features
          ? !Array.isArray(data) || !data.every(isObject)
          : !isObject(data)
      ) {
        throw new Error(`the data of a ${name} event is not what it should be`);
      }
      if (name === SSEResultState.Features) this._needsFullSet = false;
      return data;
    } catch (e) {
      this._lastEventId = undefined;
      this._needsFullSet = true;
      throw e;
    }
  }

  private _warnedHeadersNotSent = false;

  private warnHeadersNotSent() {
    if (!this._warnedHeadersNotSent) {
      this._warnedHeadersNotSent = true;
      fhLog.warn(
        "[featurehubsdk] extra headers are configured, but a browser's EventSource cannot send headers: they " +
          "are only sent when polling",
      );
    }
  }

  /** a request for a new connection (ours, or the browser's own reconnection) has just been made */
  private connectionStarted() {
    this._byeReceived = false;
    this._resetDue = false;
    this.clearThresholdTimer();

    this._thresholdTimer = setTimeout(() => {
      this._thresholdTimer = undefined;
      // the connection has lasted: it is not short, and an event it delivered resets the failures
      this._shortConnections = 0;
      this._shortConnectionsWarned = false;
      if (this._resetDue) {
        this._failures = 0;
        this._resetDue = false;
      }
    }, FeatureHubEventSourceClient.shortConnectionThresholdMs);
  }

  private connectionWorks() {
    if (this._thresholdTimer === undefined) {
      this._failures = 0;
    } else {
      // a short connection's events never reset the failures, so wait for the threshold
      this._resetDue = true;
    }
  }

  private clearThresholdTimer() {
    if (this._thresholdTimer !== undefined) {
      clearTimeout(this._thresholdTimer);
      this._thresholdTimer = undefined;
    }
  }

  /**
   * featurehub-protocol.yaml featurehub_edge.streaming.connection_errors: a 4xx means the key or environment
   * is rejected, for good. A browser's EventSource closing hides the status, so it is final too. Anything
   * else (a 5xx, a response that is not an event stream, a network error, the stream ending) is temporary:
   * the provider stays ready and we reconnect. A connection that ends after Edge's bye, having lasted past
   * the short-connection threshold, ended cleanly; any other end is a failure, counted towards the backoff
   * and the maximum attempts.
   */
  private connectionError(e: Event) {
    if (this._stopped || this._failed) {
      return;
    }

    // the node eventsource library gives the HTTP status as code (older versions as status)
    const status = (e as { code?: number }).code ?? (e as { status?: number }).status;
    const readyState = this.eventSource?.readyState;
    const short = this._thresholdTimer !== undefined;
    const clean = this._byeReceived && !short;
    this.clearThresholdTimer();

    if (status !== undefined && status >= 400 && status < 500) {
      this.permanentFailure(`FeatureHub rejected the connection (${status})`);
      return;
    }

    const sdkReconnects =
      FeatureHubEventSourceClient.sdkManagesReconnection || readyState === EVENT_SOURCE_CLOSED;

    if (
      !FeatureHubEventSourceClient.sdkManagesReconnection &&
      readyState === EVENT_SOURCE_CLOSED &&
      status === undefined
    ) {
      // a browser EventSource that has given up: it does not tell us why, so it could be a 4xx
      this.permanentFailure("the event source closed");
      return;
    }

    // the features we hold are still the latest known
    this._repository.notify(SSEResultState.Bye, null, "streaming-service");

    if (clean) {
      this._failures = 0;
    } else {
      this._failures++;
      this.countShortConnection(short);

      const maxAttempts = FeatureHubEventSourceClient.reconnectPolicy.maxAttempts;
      if (maxAttempts !== undefined && this._failures > maxAttempts) {
        this.permanentFailure(`streaming failed ${this._failures} times in a row`);
        return;
      }
    }

    if (sdkReconnects) {
      this.scheduleReconnect(clean ? undefined : status, clean ? 1 : this._failures);
    } else {
      // the browser is reconnecting by itself (sending Last-Event-ID), and that request starts now
      // not the event itself, which has the URL
      fhLog.trace("streaming connection lost, the browser is reconnecting");
      this.connectionStarted();
    }
  }

  private countShortConnection(short: boolean) {
    if (!short) {
      this._shortConnections = 0;
      return;
    }

    this._shortConnections++;
    if (this._shortConnections >= 3 && !this._shortConnectionsWarned) {
      this._shortConnectionsWarned = true;
      fhLog.warn(
        "[featurehubsdk] streaming connections to FeatureHub keep ending within seconds: something in front of " +
          "Edge (a CDN, cache or proxy) is ending its event streams early. Edge's event streams must not be cached.",
      );
    }
  }

  private permanentFailure(reason: string) {
    fhLog.error(`[featurehubsdk] ${reason}, stopping streaming.`);
    this._failed = true;
    this._repository.notify(SSEResultState.Failure, null, "streaming-service");
    this.close();
  }

  public get failed(): boolean {
    return this._failed;
  }

  /** the delay before reconnecting after the given number of consecutive failures */
  public static reconnectDelay(status: number | undefined, failures: number): number {
    const policy = FeatureHubEventSourceClient.reconnectPolicy;
    const serverError = status !== undefined && status !== 200;
    const base = serverError ? policy.serverErrorDelayMs : policy.networkErrorDelayMs;
    const delay = base * Math.pow(Math.max(policy.backoffMultiplier, 1), Math.max(failures - 1, 0));

    return Math.max(Math.min(delay, policy.maxDelayMs), minimumReconnectDelayMs);
  }

  private scheduleReconnect(status: number | undefined, failures: number) {
    this.closeEventSource();

    const delay = FeatureHubEventSourceClient.reconnectDelay(status, failures);
    fhLog.trace(
      `streaming connection ended (${status ?? "no status"}), reconnecting in ${delay}ms`,
    );

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = undefined;
      this.init();
    }, delay);
  }

  private closeEventSource() {
    this.clearThresholdTimer();

    if (this.eventSource != null) {
      const es = this.eventSource;
      this.eventSource = undefined;
      es.close();
    }
  }

  close() {
    this._contextChanges++;
    this._change = undefined;
    this.disconnect();
    // nothing more will come for whoever is waiting
    this._awaiting?.done();
  }

  private disconnect() {
    if (this._reconnectTimer !== undefined) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = undefined;
    }

    this.closeEventSource();
  }

  clientEvaluated(): boolean {
    return this._config.clientEvaluated();
  }

  async contextChange(header: string): Promise<void> {
    // ignore if not client evaluated
    if (this.clientEvaluated()) return;

    if (this._change?.header === header) return this._change.connected;
    // asked again for the context there is: its stream is open, or is to be opened again
    const live = this.eventSource !== undefined || this._reconnectTimer !== undefined;
    if (!this._contextChanging && live && header === this._header) return;

    const change = { header, connected: this.connectFor(header, ++this._contextChanges) };
    this._change = change;
    try {
      await change.connected;
    } finally {
      if (this._change === change) this._change = undefined;
    }
  }

  private async connectFor(header: string, change: number): Promise<void> {
    // from here on, nothing for the previous context counts, and nothing connects for it again
    this._contextChanging = true;
    this.disconnect();

    const sha = await contextSha(header, FeatureHubEventSourceClient.contextHash);
    // it has changed again, which connects, or been closed
    if (change !== this._contextChanges) return;

    this._header = header;
    this._contextSha = sha;
    // the last event id belongs to the old context: sending it would get us nothing for the new one
    this._lastEventId = undefined;
    // nor is the id of an update before the new one's full set of any use, as the update is not applied
    this._needsFullSet = true;
    this._contextChanging = false;

    this.init();
  }

  /**
   * Waits for the current context's features, which arrive on the stream some time after contextChange has
   * opened it, or until the stream is closed or fails for good. The caller limits how long it waits.
   */
  awaitFeatures(): Promise<void> {
    const connected =
      this.eventSource !== undefined ||
      this._reconnectTimer !== undefined ||
      this._change !== undefined;
    if (
      !connected || // closed, so nothing will come
      this._repository.readyness === Readyness.Ready ||
      this._environmentStale ||
      this._failed ||
      this._config.isClosed === true
    ) {
      return Promise.resolve();
    }

    if (this._awaiting === undefined) {
      let settle!: () => void;
      const promise = new Promise<void>((resolve) => (settle = resolve));
      const onReadiness = (readiness: Readyness) => {
        if (readiness === Readyness.Ready) done();
      };
      const done = () => {
        this._awaiting = undefined;
        this._repository.removeReadinessListener(onReadiness);
        settle();
      };
      this._awaiting = { promise, done };
      this._repository.addReadinessListener(onReadiness);
    }

    return this._awaiting?.promise ?? Promise.resolve();
  }

  poll(): Promise<void> {
    // a reconnection that is waiting out its backoff is not hurried along
    if (this.eventSource === undefined && this._reconnectTimer === undefined) {
      this.init();
    }

    return new Promise<void>((resolve) => resolve());
  }

  requiresReplacementOnHeaderChange(): boolean {
    return true;
  }

  public get environmentStale(): boolean {
    return this._environmentStale;
  }

  /**
   * A config event holding an edge.stale key, whatever its value, means the environment will never change
   * again: close the stream and never reconnect. A config without one, or whose data is not an object, is
   * ignored.
   */
  private processConfig(data: unknown) {
    if (
      data === null ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      !("edge.stale" in data)
    ) {
      return;
    }

    fhLog.warn(
      "[featurehubsdk] FeatureHub says this environment is stale, you will not get any more updates.",
    );
    this._environmentStale = true;
    this._stopped = true;
    this.close();
    this._repository.markEnvironmentStale();
  }
}
