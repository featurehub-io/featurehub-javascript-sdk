import { render, screen, waitFor } from "@solidjs/testing-library";
import {
  EdgeFeatureHubConfig,
  type EdgeService,
  FeatureHub as fhStatic,
  type FeatureState,
  FeatureValueType,
  Readyness,
  SSEResultState,
} from "featurehub-javascript-client-sdk";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FeatureHub, useFeature } from "..";

// The component against a real config and repository, fed by a fake edge service, so the repository's
// behaviour (featurehub-protocol.yaml repository) reaches Solid as it does in an application:
// readiness broadcast only on change, Stale during a context change and after a permanent stop, and
// feature changes told by their own event.

class FakeEdge implements EdgeService {
  readonly headers: string[] = [];
  closed = false;

  contextChange(header: string): Promise<void> {
    this.headers.push(header);
    return Promise.resolve();
  }

  clientEvaluated(): boolean {
    return false;
  }

  requiresReplacementOnHeaderChange(): boolean {
    return false;
  }

  close(): void {
    this.closed = true;
  }

  poll(): Promise<void> {
    return Promise.resolve();
  }
}

const url = "http://localhost:8085";
let keyCount = 0;

function setup() {
  // a server-evaluated key, new for each test: EdgeFeatureHubConfig.config() keeps one config per url/key
  const apiKey = `default/env-ling/kwong-pastry-${++keyCount}`;
  const config = EdgeFeatureHubConfig.config(url, apiKey);
  const edge = new FakeEdge();
  config.edgeServiceProvider(() => edge);
  const repo = config.repository();

  const broadcasts: Readyness[] = [];
  config.addReadinessListener((r) => broadcasts.push(r), true);

  return { apiKey, config, edge, repo, broadcasts };
}

const pastry = (value: string | null, version: number, l: boolean | null = false): FeatureState =>
  ({
    id: "kwong-pastry-id",
    key: "kwong_pastry",
    version,
    type: FeatureValueType.String,
    value,
    l,
  }) as FeatureState;

function Flag() {
  const value = useFeature<string>("kwong_pastry");
  return <span data-testid="flag">{value() === undefined ? "(none)" : value()}</span>;
}

const flag = () => screen.queryByTestId("flag")?.textContent;

describe("FeatureHub with a real repository", () => {
  afterEach(() => {
    fhStatic.setConfig(undefined);
    fhStatic.setContext(undefined);
  });

  it("waits for the first full set, sending the user key as the context", async () => {
    const { apiKey, edge, repo, broadcasts } = setup();

    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey="lingling">
        <Flag />
      </FeatureHub>
    ));

    expect(screen.queryByTestId("flag")).not.toBeInTheDocument();
    expect(edge.headers).toContain("userkey=lingling");

    repo.notify(SSEResultState.Features, [pastry("omu&co", 1)], "test");

    await waitFor(() => expect(flag()).toBe("omu&co"));
    expect(broadcasts).toEqual([Readyness.Ready]);
  });

  it("updates a feature from a later full set, with no readiness broadcast", async () => {
    const { apiKey, repo, broadcasts } = setup();

    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey="lingling">
        <Flag />
      </FeatureHub>
    ));
    repo.notify(SSEResultState.Features, [pastry("omu&co", 1)], "test");
    await waitFor(() => expect(flag()).toBe("omu&co"));

    // every poll delivers a full set: an unchanged one changes nothing, a changed one only the feature
    repo.notify(SSEResultState.Features, [pastry("omu&co", 1)], "test");
    repo.notify(SSEResultState.Features, [pastry("always wonder", 2)], "test");

    await waitFor(() => expect(flag()).toBe("always wonder"));
    expect(broadcasts).toEqual([Readyness.Ready]);
  });

  it("keeps rendering through a context change, then shows the new context's value", async () => {
    const { apiKey, config, edge, repo, broadcasts } = setup();

    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey="lingling">
        <Flag />
      </FeatureHub>
    ));
    repo.notify(SSEResultState.Features, [pastry("omu&co", 1)], "test");
    await waitFor(() => expect(flag()).toBe("omu&co"));

    void config.newContext().attributeValue("plan", "paid").build();

    // the old context's features are still held and shown while the new ones are fetched
    await waitFor(() => expect(edge.headers.at(-1)).toBe("plan=paid,userkey=lingling"));
    expect(config.readiness).toBe(Readyness.Stale);
    expect(flag()).toBe("omu&co");

    repo.notify(SSEResultState.Features, [pastry("keep silent", 1)], "test");

    await waitFor(() => expect(flag()).toBe("keep silent"));
    expect(broadcasts).toEqual([Readyness.Ready, Readyness.Stale, Readyness.Ready]);
  });

  it("keeps the last features when the connection fails after them", async () => {
    const { apiKey, config, repo } = setup();

    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey="lingling">
        <Flag />
      </FeatureHub>
    ));
    repo.notify(SSEResultState.Features, [pastry("omu&co", 1)], "test");
    await waitFor(() => expect(flag()).toBe("omu&co"));

    repo.notify(SSEResultState.Failure, null, "test");

    expect(config.readiness).toBe(Readyness.Stale);
    expect(repo.connectionFailed).toBe(true);
    await waitFor(() => expect(flag()).toBe("omu&co"));
  });

  it("does not rebuild the context when readiness goes Stale", async () => {
    const { apiKey, config, edge, repo } = setup();

    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey="lingling">
        <Flag />
      </FeatureHub>
    ));
    repo.notify(SSEResultState.Features, [pastry("omu&co", 1)], "test");
    await waitFor(() => expect(flag()).toBe("omu&co"));
    // let the builds that readiness started settle
    await new Promise((resolve) => setTimeout(resolve, 20));
    const contextChanges = edge.headers.length;

    // stopped for good: a rebuild would ask the edge to reconnect, for nothing
    repo.notify(SSEResultState.Failure, null, "test");
    expect(config.readiness).toBe(Readyness.Stale);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(edge.headers.length).toBe(contextChanges);
    expect(flag()).toBe("omu&co");
  });

  it("keeps the last features when the environment goes stale", async () => {
    const { apiKey, config, repo } = setup();

    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey="lingling">
        <Flag />
      </FeatureHub>
    ));
    repo.notify(SSEResultState.Features, [pastry("omu&co", 1)], "test");
    await waitFor(() => expect(flag()).toBe("omu&co"));

    repo.markEnvironmentStale();

    expect(config.readiness).toBe(Readyness.Stale);
    await waitFor(() => expect(flag()).toBe("omu&co"));
  });

  it("renders nothing when the connection fails before any features", async () => {
    const { apiKey, config, repo } = setup();

    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey="lingling">
        <Flag />
      </FeatureHub>
    ));
    repo.notify(SSEResultState.Failure, null, "test");

    expect(config.readiness).toBe(Readyness.Failed);
    // give any (wrong) render the chance to happen
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId("flag")).not.toBeInTheDocument();
  });

  it("shows a deleted feature as having no value, and a null lock as unlocked", async () => {
    const { apiKey, repo } = setup();

    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey="lingling">
        <Flag />
      </FeatureHub>
    ));
    repo.notify(SSEResultState.Features, [pastry("omu&co", 1, null)], "test");
    await waitFor(() => expect(flag()).toBe("omu&co"));
    expect(repo.feature("kwong_pastry").locked).toBe(false);

    repo.notify(SSEResultState.DeleteFeature, pastry(null, 2), "test");

    await waitFor(() => expect(flag()).toBe("(none)"));
  });

  it("closes the config, and its connection, when it unmounts", async () => {
    const { apiKey, config, edge, repo } = setup();

    const { unmount } = render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey="lingling">
        <Flag />
      </FeatureHub>
    ));
    repo.notify(SSEResultState.Features, [pastry("omu&co", 1)], "test");
    await waitFor(() => expect(flag()).toBe("omu&co"));

    unmount();

    expect(edge.closed).toBe(true);
    expect(config.isClosed).toBe(true);
  });
});

// a server-evaluated key is for one user (featurehub-protocol.yaml single_context.one_user)
describe("FeatureHub when the user changes", () => {
  let requests: Array<{ user: string; answer: () => void }>;

  beforeEach(() => {
    requests = [];
    vi.stubGlobal(
      "fetch",
      (_url: string, init: { headers: Record<string, string> }) =>
        new Promise<Response>((resolve) => {
          const user = init.headers["x-featurehub"] ?? "";
          const features = [pastry(`for ${user}`, 1)];
          requests.push({
            user,
            answer: () => resolve(new Response(JSON.stringify([{ id: "e", features }]))),
          });
        }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fhStatic.setConfig(undefined);
    fhStatic.setContext(undefined);
  });

  const answerAll = () => requests.splice(0).forEach((r) => r.answer());

  it.each(["userKey", "username"])("makes a new config for another %s, and waits", async (prop) => {
    const apiKey = `default/env-ling/tofu-${++keyCount}`;
    const [user, setUser] = createSignal<string | undefined>();
    render(() => (
      <FeatureHub
        url={url}
        apiKey={apiKey}
        userKey={prop === "userKey" ? user() : undefined}
        username={prop === "username" ? user() : undefined}
      >
        <Flag />
      </FeatureHub>
    ));
    const anonymous = EdgeFeatureHubConfig.config(url, apiKey);

    await waitFor(() => expect(requests.map((r) => r.user)).toContain(""));
    answerAll();
    await waitFor(() => expect(flag()).toBe("for "));

    setUser("ling");
    expect(anonymous.isClosed).toBe(true);
    // never the values from before the sign-in
    expect(screen.queryByTestId("flag")).not.toBeInTheDocument();
    await waitFor(() => expect(requests.map((r) => r.user)).toContain("userkey=ling"));
    answerAll();
    await waitFor(() => expect(flag()).toBe("for userkey=ling"));
    expect(EdgeFeatureHubConfig.config(url, apiKey)).not.toBe(anonymous);
  });

  it("shows no value of the last user's while not waiting for ready", async () => {
    const apiKey = `default/env-ling/tofu-${++keyCount}`;
    const [user, setUser] = createSignal("ling");
    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey={user()} waitForReady={false}>
        <Flag />
      </FeatureHub>
    ));
    await waitFor(() => expect(requests).not.toEqual([]));
    answerAll();
    await waitFor(() => expect(flag()).toBe("for userkey=ling"));
    setUser("orm");
    expect(flag()).toBe("(none)");
    await waitFor(() => expect(requests.map((r) => r.user)).toContain("userkey=orm"));
    answerAll();
    await waitFor(() => expect(flag()).toBe("for userkey=orm"));
  });

  it("keeps its config with a client-evaluated key", () => {
    const apiKey = `default/env-ling/tofu*${++keyCount}`;
    const [user, setUser] = createSignal("ling");
    render(() => (
      <FeatureHub url={url} apiKey={apiKey} userKey={user()}>
        <Flag />
      </FeatureHub>
    ));
    const config = EdgeFeatureHubConfig.config(url, apiKey);
    setUser("orm");
    expect(EdgeFeatureHubConfig.config(url, apiKey)).toBe(config);
    expect(config.isClosed).toBe(false);
  });

  it("leaves the user of a shared config alone when it is given none", async () => {
    const { apiKey, config, edge } = setup();
    fhStatic.set(config, config.newContext().userKey("ling"));
    render(() => (
      <FeatureHub url={url} apiKey={apiKey} waitForReady={false}>
        <Flag />
      </FeatureHub>
    ));
    await waitFor(() => expect(edge.headers).toEqual(["userkey=ling"]));
  });
});
