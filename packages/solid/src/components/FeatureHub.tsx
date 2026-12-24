import {
  type ClientContext,
  EdgeFeatureHubConfig,
  type ExtraHeaders,
  FeatureHub as fh,
  type FeatureHubConfig,
  fhLog,
  Readyness,
} from "featurehub-javascript-client-sdk";
import {
  type Accessor,
  type Component,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  type JSX,
  on,
  onCleanup,
  Show,
  untrack,
} from "solid-js";

export type UseFeatureHub = {
  /** The FeatureHub config object */
  readonly config: Accessor<FeatureHubConfig>;
  /** The FeatureHub client context */
  readonly client: Accessor<ClientContext>;
  /** Whether the SDK is ready and flags are loaded */
  readonly ready: Accessor<boolean>;
};

export const FeatureHubContext = createContext<UseFeatureHub | null>(null, {
  name: "FeatureHub",
});

type Props = {
  /** The url to the running instance of the FeatureHub EDGE API */
  readonly url: string;
  /** The FeatureHub API key -- can be found in the FeatureHub Admin Console */
  readonly apiKey: string;
  /** Scopes FeatureHub context to userKey -- otherwise, context will be anonymous. */
  readonly userKey?: string;
  /** @deprecated Use `userKey` instead. */
  readonly username?: string;
  /** Interval (in milliseconds) to poll FeatureHub for updates. [default: 60 seconds] */
  readonly pollInterval?: number;
  /** Connection type (rest-active, rest-passive, streaming). Defaults to rest-active */
  readonly connectionType?: string;
  /**
   * Headers to send to FeatureHub Edge with every request (an API gateway's, say). Read when the config is
   * created; pass a function for values that change, as it is called for each request. A browser cannot send
   * headers when streaming, so they are only sent when polling.
   */
  readonly headers?: ExtraHeaders;
  /** Wait until the repository becomes ready before rendering the children. [default: true] */
  readonly waitForReady?: boolean;
  /** The Solid application tree to inject the FeatureHub client into */
  readonly children: JSX.Element;
};

const DEFAULT_POLL_INTERVAL = 60000;

export const FeatureHub: Component<Props> = (props): JSX.Element => {
  const useSharedConfiguration = fh.isCompletelyConfigured();
  const userKey = () => props.username ?? props.userKey ?? "";

  const [readiness, setReadiness] = createSignal(Readyness.NotReady);
  // the config that has become ready: a new one has its own features to wait for
  const [readyConfig, setReadyConfig] = createSignal<FeatureHubConfig>();

  // a server-evaluated key's config is for one user, so another user (or signing in or out) needs a new one
  const configUser = createMemo(() => (props.apiKey?.includes("*") ? "" : userKey()));
  let own: { config: FeatureHubConfig; user: string } | undefined;

  const config = createMemo<FeatureHubConfig>(() => {
    if (useSharedConfiguration) {
      return fh.config;
    }

    const user = configUser();
    if (own && own.user !== user) {
      own.config.forceClose();
    }
    const cfg = EdgeFeatureHubConfig.config(props.url, props.apiKey);
    own = { config: cfg, user };
    // an interval must be 0 or at least 5 seconds: a prop that is not is logged, and the default used,
    // rather than failing the render
    const interval = props.pollInterval ?? DEFAULT_POLL_INTERVAL;
    const poll = (mode: (ms: number) => unknown) => {
      try {
        mode(interval);
      } catch (e) {
        fhLog.error(
          `FeatureHub Solid SDK: pollInterval ${interval} is not used, polling every 60s`,
          e,
        );
        mode(DEFAULT_POLL_INTERVAL);
      }
    };
    if (props.connectionType?.toLowerCase() === "rest-passive") {
      poll((ms) => cfg.restPassive(ms));
    } else if (props.connectionType?.toLowerCase() === "streaming") {
      cfg.streaming();
    } else {
      poll((ms) => cfg.restActive(ms));
    }

    // read once, without tracking it: pass a function for values that change
    const headers = untrack(() => props.headers);
    if (headers) {
      cfg.headers(headers);
    }

    return cfg;
  });

  const isReady = () => readyConfig() !== undefined && readyConfig() === config();

  const client = createMemo(() => {
    if (useSharedConfiguration) {
      return fh.context;
    }
    return config().newContext();
  });

  const build = async (c: ClientContext, uk: string) => {
    // a shared config's user is the application's to give, and may not be changed with a server-evaluated key
    if (uk || !useSharedConfiguration || untrack(config).clientEvaluated?.()) {
      c.userKey(uk);
    }
    try {
      await c.build();
    } catch (e) {
      fhLog.error("FeatureHub Solid SDK: the context is not used.", e);
    }
  };

  // Handle initialization and readiness listener
  createEffect(() => {
    const cfg = config();
    const id = cfg.addReadinessListener(setReadiness, true);
    onCleanup(() => cfg.removeReadinessListener(id));
  });

  // Perform initial build on mount
  createEffect(() => {
    const c = client();
    const uk = userKey();
    void build(c, uk);
  });

  // Handle readiness state changes and userKey updates
  createEffect(
    on([readiness, userKey, client], (_, prev) => {
      // Skip the first run as we handle it in the initial build effect above
      if (!prev) return;

      const r = readiness();
      const uk = userKey();
      const c = client();

      switch (r) {
        case Readyness.Failed:
          if (!isReady()) fhLog.error("FeatureHub Solid SDK: Connection failed!");
          break;
        case Readyness.NotReady:
          if (!isReady()) fhLog.trace("FeatureHub Solid SDK: Connection not ready yet!");
          break;
        case Readyness.Stale:
          // the last features are still held and shown: Stale comes during a context change (which the
          // build that changed it is already handling) or once the connection has stopped for good, so
          // building again would only ask the edge to reconnect, for nothing
          break;
        default: {
          fhLog.log(
            `FeatureHub Solid SDK: Connection ready! Using context with userKey: ${uk || "anonymous"}`,
          );
          const cfg = config();
          void build(c, uk).then(() => setReadyConfig(cfg));
        }
      }
    }),
  );

  onCleanup(() => {
    if (!useSharedConfiguration) {
      fhLog.trace("FeatureHub Solid SDK: Terminating connection!");
      config().close();
    }
  });

  return (
    <FeatureHubContext.Provider value={{ config, client, ready: isReady }}>
      <Show when={props.waitForReady === false || isReady()} fallback={<></>}>
        {props.children}
      </Show>
    </FeatureHubContext.Provider>
  );
};
