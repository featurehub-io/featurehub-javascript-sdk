import { Substitute, type SubstituteOf } from "@fluffy-spoon/substitute";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type EventSourceProvider,
  type FeatureHubConfig,
  FeatureHubEventSourceClient,
  fhLog,
  type InternalFeatureRepository,
  SSEResultState,
} from "../index";

interface FakeEvent {
  data: string;
  lastEventId?: string;
}

class FakeEventSource {
  static created: FakeEventSource[] = [];
  onerror: ((e: unknown) => void) | undefined;
  readyState = 1;
  closed = false;
  listeners = new Map<string, (e: FakeEvent) => void>();

  constructor(public url: string) {
    FakeEventSource.created.push(this);
  }

  addEventListener(name: string, l: (e: FakeEvent) => void) {
    this.listeners.set(name, l);
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

// featurehub-protocol.yaml featurehub_edge.streaming.heartbeat: an ack whose data is a JSON string, with no id
describe("Edge's SSE heartbeat", () => {
  let config: SubstituteOf<FeatureHubConfig>;
  let repo: InternalFeatureRepository;
  let notified: SSEResultState[];
  let originalProvider: EventSourceProvider;
  const originalPolicy = { ...FeatureHubEventSourceClient.reconnectPolicy };
  const originalThreshold = FeatureHubEventSourceClient.shortConnectionThresholdMs;

  beforeEach(() => {
    config = Substitute.for<FeatureHubConfig>();
    config.url().returns("http://localhost/features/default/keep-silent");
    config.clientEvaluated().returns(true);
    notified = [];
    repo = {
      notify: (state: SSEResultState) => notified.push(state),
    } as unknown as InternalFeatureRepository;
    originalProvider = FeatureHubEventSourceClient.eventSourceProvider;
    FakeEventSource.created = [];
    FeatureHubEventSourceClient.eventSourceProvider = (url) =>
      new FakeEventSource(url) as unknown as ReturnType<EventSourceProvider>;
  });

  afterEach(() => {
    FeatureHubEventSourceClient.eventSourceProvider = originalProvider;
    FeatureHubEventSourceClient.reconnectPolicy = { ...originalPolicy };
    FeatureHubEventSourceClient.shortConnectionThresholdMs = originalThreshold;
    vi.restoreAllMocks();
  });

  async function connected() {
    const client = new FeatureHubEventSourceClient(config, repo);
    await client.poll();
    return { client, es: FakeEventSource.created[0]! };
  }

  it.each(['"❤️"', "❤️", "", '{"status":"discover"}', "[1,2]"])(
    "ignores an ack with data %o, without failing to decode it",
    async (data) => {
      const error = vi.spyOn(fhLog, "error");
      const { es } = await connected();

      es.listeners.get("ack")!({ data });

      expect(notified).toEqual([]);
      expect(error).not.toHaveBeenCalled();
    },
  );

  it("leaves the last event id as it was", async () => {
    const { client, es } = await connected();
    es.listeners.get("features")!({ data: "[]", lastEventId: "fwend-7" });

    // an event with no id: field gives an empty lastEventId
    es.listeners.get("ack")!({ data: '"❤️"', lastEventId: "" });

    expect(client.lastEventId).toBe("fwend-7");
    expect(notified).toEqual([SSEResultState.Features]);
  });

  it("shows the connection works, resetting the failure count after the short-connection threshold", async () => {
    FeatureHubEventSourceClient.reconnectPolicy = { ...originalPolicy, maxAttempts: 1 };
    FeatureHubEventSourceClient.shortConnectionThresholdMs = 20;
    const { client, es } = await connected();
    es.readyState = 0; // the browser reconnects by itself

    // each connection ends without a bye (a failure), but carried a heartbeat once past the threshold
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 30));
      es.listeners.get("ack")!({ data: '"❤️"' });
      es.onerror!({});
    }

    expect(client.failed).toBe(false);
  });
});
