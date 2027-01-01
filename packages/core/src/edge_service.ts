import type { ContextRecord } from "./client_context";

export interface EdgeService {
  /**
   * The context of a server-evaluated connection has changed: header is its x-featurehub form, and
   * attributes the context itself, for an edge service that sends it another way (the snapshot client sends
   * it as query parameters).
   */
  contextChange(header: string, attributes?: ContextRecord): Promise<void>;

  /**
   * For an edge service whose contextChange finishes before the new context's features have arrived, as a
   * stream's does: waits for them, or until none can come. The caller limits how long it waits. Without it,
   * contextChange is taken to have them.
   */
  awaitFeatures?(): Promise<void>;

  clientEvaluated(): boolean;

  // do we need a new one if the header changes?
  requiresReplacementOnHeaderChange(): boolean;

  close(): void;

  /**
   * It was closed, and its config has made another connection in its place: nothing it still brings may be used, a
   * rejection included (featurehub-protocol.yaml transport.one_connection). Only needed by an edge service that uses
   * the answer to a request made before it was closed.
   */
  replaced?(): void;

  poll(fromUsage?: boolean): Promise<void>;

  /**
   * The application has initialised its config again, as its only request (with a polling interval of 0) failed: makes
   * one more. Only needed by an edge service whose poll() would not.
   */
  pollAgain?(): Promise<void>;

  /**
   * Whether FeatureHub has answered a request with features. Only needed by an edge service that also brings features
   * that were not asked for just now, such as those a browser keeps.
   */
  readonly answered?: boolean;
}
