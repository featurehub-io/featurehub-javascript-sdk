import { describe, expect, it } from "vitest";

import {
  ClientEvalFeatureContext,
  ClientFeatureRepository,
  type EdgeService,
  type FeatureState,
  FeatureValueType,
  RolloutStrategyAttributeConditional,
  RolloutStrategyFieldType,
  SSEResultState,
} from "../index";

// featurehub-protocol.yaml repository: renamed_feature, out_of_date_store, update_rule

const EDGE = "streaming-service";
const STORE = "redis-store";

const f = (id: string, version: number, key: string, value: unknown = `value-${id}`) =>
  ({ id, key, version, type: FeatureValueType.String, value, l: false }) as FeatureState;

const held = (repo: ClientFeatureRepository) =>
  Object.fromEntries(repo.serverProvidedFeatureKeys.map((k) => [k, repo.getString(k)]));

function listening(repo: ClientFeatureRepository, ...keys: string[]) {
  const calls: string[] = [];
  keys.forEach((k) =>
    repo.feature(k).addListener((h) => calls.push(`${h.key}=${h.str ?? "nothing"}`)),
  );
  return calls;
}

const features = (repo: ClientFeatureRepository, source: string, ...all: FeatureState[]) =>
  repo.notify(SSEResultState.Features, all, source);
const single = (repo: ClientFeatureRepository, source: string, one: FeatureState) =>
  repo.notify(SSEResultState.Feature, one, source);

/** a full set, and a single feature */
const ways: Array<[string, typeof single]> = [
  ["a full set", (repo, source, one) => features(repo, source, one)],
  ["a single feature", single],
];

describe("a renamed feature", () => {
  describe.each(ways)("in %s", (_name, send) => {
    it.each([1, 2])("moves to its new key at version %i", (version) => {
      const repo = new ClientFeatureRepository();
      const oldHandle = repo.feature("omu");
      const newHandle = repo.feature("omu_co");
      const calls = listening(repo, "omu", "omu_co");
      features(repo, EDGE, f("1", 1, "omu", "tofu"));
      calls.length = 0;

      send(repo, EDGE, f("1", version, "omu_co", "tofu"));

      expect(newHandle.str).toBe("tofu");
      expect(oldHandle.str).toBeUndefined();
      expect(oldHandle.exists).toBe(false);
      expect(calls.sort()).toEqual(["omu=nothing", "omu_co=tofu"]);
    });

    it("is removed by a delete with either key", () => {
      for (const key of ["omu", "omu_co"]) {
        const repo = new ClientFeatureRepository();
        features(repo, EDGE, f("1", 1, "omu"));
        send(repo, EDGE, f("1", 2, "omu_co"));
        repo.notify(SSEResultState.DeleteFeature, { id: "1", key, version: 0 }, EDGE);
        expect(held(repo)).toEqual({});
      }
    });

    it("follows the same rule when held back", async () => {
      const repo = new ClientFeatureRepository();
      repo.catchAndReleaseMode = true;
      features(repo, EDGE, f("1", 1, "omu"));
      let told = 0;
      repo.addPostLoadNewFeatureStateAvailableListener(() => told++);

      send(repo, EDGE, f("1", 1, "omu_co"));
      expect(held(repo)).toEqual({ omu: "value-1" });
      expect(told).toBe(1);

      single(repo, EDGE, f("1", 0, "omu", "late"));
      features(repo, STORE, f("1", 1, "omu", "stored"));
      await repo.release();
      expect(held(repo)).toEqual({ omu_co: "value-1" });
    });
  });

  it("is not undone by a late update from before the rename", () => {
    const repo = new ClientFeatureRepository();
    features(repo, EDGE, f("1", 2, "omu_co"));
    const calls = listening(repo, "omu", "omu_co");
    single(repo, EDGE, f("1", 1, "omu", "late"));
    expect(held(repo)).toEqual({ omu_co: "value-1" });
    expect(calls).toEqual([]);
  });

  it("is applied whatever the versions in the source's full set, but not in a store's", () => {
    const repo = new ClientFeatureRepository();
    features(repo, EDGE, f("1", 5, "omu"));
    features(repo, STORE, f("1", 4, "omu_co"));
    expect(held(repo)).toEqual({ omu: "value-1" });
    features(repo, EDGE, f("1", 4, "omu_co"));
    expect(held(repo)).toEqual({ omu_co: "value-1" });
    // the same key and id at a lower version is still out of date
    features(repo, EDGE, f("1", 3, "omu_co", "older"));
    expect(held(repo)).toEqual({ omu_co: "value-1" });
  });

  it.each([EDGE, STORE])(
    "can swap keys with another in one set from %s, in any order",
    (source) => {
      for (const reverse of [false, true]) {
        const repo = new ClientFeatureRepository();
        features(repo, EDGE, f("1", 1, "ling"), f("2", 5, "orm"));
        const swapped = [f("1", 2, "orm"), f("2", 6, "ling")];
        features(repo, source, ...(reverse ? swapped.reverse() : swapped));
        expect(held(repo)).toEqual({ ling: "value-2", orm: "value-1" });
      }
    },
  );

  it("changes neither key when the feature with the new one is newer", () => {
    const start = () => {
      const repo = new ClientFeatureRepository();
      features(repo, EDGE, f("1", 1, "ling"), f("2", 5, "orm"));
      return repo;
    };
    const unchanged = { ling: "value-1", orm: "value-2" };

    let repo = start();
    single(repo, EDGE, f("1", 2, "orm"));
    expect(held(repo)).toEqual(unchanged);

    repo = start();
    features(repo, STORE, f("1", 2, "orm"));
    expect(held(repo)).toEqual(unchanged);

    repo = start();
    features(repo, EDGE, f("1", 2, "orm"));
    expect(held(repo)).toEqual({ orm: "value-1" });
  });

  it("leaves a chain of renames as it was when the last of them is rejected", () => {
    const repo = new ClientFeatureRepository();
    features(repo, EDGE, f("1", 1, "a"), f("2", 1, "b"), f("3", 9, "c"));
    features(repo, STORE, f("1", 2, "b"), f("2", 3, "c"));
    // 2 cannot take c from the newer 3, so b is not free, though 1 is newer than the 2 there
    expect(repo.getString("c")).toBe("value-3");
    expect(repo.getString("b")).toBe("value-1");
  });
});

describe("a store's copy from before a rename", () => {
  describe.each(ways)("in %s", (_name, send) => {
    it.each([
      ["key", f("1", 1, "omu", "stored")],
      ["type", { ...f("1", 1, "omu_co", true), type: FeatureValueType.Boolean }],
    ])("does not bring back another %s", (_what, stored) => {
      const repo = new ClientFeatureRepository();
      features(repo, EDGE, f("1", 1, "omu_co"));
      const calls = listening(repo, "omu", "omu_co");
      send(repo, STORE, stored);
      expect(held(repo)).toEqual({ omu_co: "value-1" });
      expect(repo.feature("omu_co").type).toBe(FeatureValueType.String);
      expect(calls).toEqual([]);

      send(repo, STORE, f("1", 2, "omu_company"));
      expect(held(repo)).toEqual({ omu_company: "value-1" });
    });
  });

  it.each([1, 5])("keeps its key, though the store has another there at version %i", (version) => {
    for (const reverse of [false, true]) {
      const repo = new ClientFeatureRepository();
      features(repo, EDGE, f("1", 1, "omu_co"));
      const stored = [f("1", 1, "omu", "stored"), f("2", version, "omu_co")];
      features(repo, STORE, ...(reverse ? stored.reverse() : stored));
      expect(held(repo)).toEqual({ omu_co: "value-1" });
    }
  });

  // id 1 was renamed from tofu to juad, and id 2 then made with the key tofu
  it.each([
    [1, 1],
    [1, 5],
    [2, 1],
    [2, 5],
  ])(
    "does not take the key from the feature that has it now: held at %i, the other stored at %i",
    async (version, other) => {
      for (const reverse of [false, true]) {
        for (const heldBack of [false, true]) {
          const repo = new ClientFeatureRepository();
          features(repo, EDGE, f("1", version, "juad"), f("2", 1, "tofu"));
          repo.catchAndReleaseMode = heldBack;
          const tofu = other === 1 ? "value-2" : "newer";
          const stored = [f("1", 1, "tofu", "stored"), f("2", other, "tofu", tofu)];
          features(repo, STORE, ...(reverse ? stored.reverse() : stored));
          await repo.release();
          expect(held(repo)).toEqual({ juad: "value-1", tofu });
        }
      }
    },
  );

  it("keeps its key, though the store's copy is older and it has a newer one there", () => {
    for (const reverse of [false, true]) {
      const repo = new ClientFeatureRepository();
      features(repo, EDGE, f("1", 2, "omu_co"));
      const deleted = f("9", 5, "omu_co");
      const stored = [f("1", 1, "omu", "stored"), deleted];
      features(repo, STORE, ...(reverse ? stored.reverse() : stored));
      expect(held(repo)).toEqual({ omu_co: "value-1" });
    }
  });

  // id 1 was renamed from char_siu to tofu and changed since, and id 2 from tofu to juad, with no new version
  it("is not taken in place of the feature that has the key now", () => {
    for (const reverse of [false, true]) {
      const repo = new ClientFeatureRepository();
      features(repo, EDGE, f("1", 1, "tofu"), f("2", 1, "juad"));
      const stored = [f("1", 2, "tofu", "newer"), f("2", 1, "tofu", "stored")];
      features(repo, STORE, ...(reverse ? stored.reverse() : stored));
      expect(held(repo)).toEqual({ tofu: "newer", juad: "value-2" });
    }
  });

  it("keeps every other feature that the store has under a key FeatureHub gave to another", () => {
    const stored = [
      f("1", 1, "uni", "old"),
      f("2", 2, "chago", "orm"),
      f("3", 2, "chago", "tofu"),
    ] as const;
    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]) {
      const repo = new ClientFeatureRepository();
      features(
        repo,
        EDGE,
        f("1", 2, "chago", "ling"),
        f("2", 1, "juad", "orm"),
        f("3", 1, "fiona", "tofu"),
      );
      features(repo, STORE, ...order.map((i) => stored[i]!));
      expect(held(repo)).toEqual({ chago: "ling", juad: "orm", fiona: "tofu" });
    }
  });

  it("changes nothing, wherever it has the features and in whatever order", () => {
    const keys = ["ling", "orm", "tofu", "juad"];
    const versions = [2, 1, 3];
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    // every key and version each feature can have in the store
    const copies = versions.map((version, i) =>
      keys.flatMap((key) =>
        Array.from({ length: version }, (_, v) =>
          f(`${i}`, v + 1, key, key === keys[i] && v + 1 === version ? `value-${i}` : "stored"),
        ),
      ),
    );
    const wrong: string[] = [];
    let tried = 0;
    for (const a of copies[0]!) {
      for (const b of copies[1]!) {
        for (const c of copies[2]!) {
          for (const order of orders) {
            tried++;
            const repo = new ClientFeatureRepository();
            features(repo, EDGE, ...versions.map((version, i) => f(`${i}`, version, keys[i]!)));
            const stored = order.map((i) => [a, b, c][i]!);
            features(repo, STORE, ...stored);
            const now = JSON.stringify(held(repo));
            if (now !== '{"ling":"value-0","orm":"value-1","tofu":"value-2"}') {
              wrong.push(
                `${stored.map((s) => `${s.id}@${s.key} v${s.version}`).join()} gave ${now}`,
              );
            }
          }
        }
      }
    }
    expect(tried).toBe(8 * 4 * 12 * 6);
    expect(wrong).toEqual([]);
  });

  it("is what FeatureHub's first set renames", () => {
    const repo = new ClientFeatureRepository();
    features(repo, STORE, f("1", 1, "omu"));
    features(repo, EDGE, f("1", 1, "omu_co"));
    expect(held(repo)).toEqual({ omu_co: "value-1" });
  });

  it("is used for a new context, rather than the previous context's value", () => {
    const repo = new ClientFeatureRepository();
    features(repo, EDGE, f("1", 1, "omu_co", "for free"));
    repo.notReady();
    features(repo, STORE, f("1", 1, "omu", "for paid"));
    expect(held(repo)).toEqual({ omu: "for paid" });
    // FeatureHub's set for paid starts the rule again
    features(repo, EDGE, f("1", 1, "omu_co", "for paid"));
    features(repo, STORE, f("1", 1, "omu", "for paid"));
    expect(held(repo)).toEqual({ omu_co: "for paid" });
  });
});

describe("the first full set for a new context", () => {
  it.each([EDGE, STORE])(
    "from %s replaces the previous context's, whatever the versions",
    (source) => {
      const repo = new ClientFeatureRepository();
      features(repo, EDGE, f("1", 5, "omu_co", "for free"));
      repo.notReady();
      // an older copy, from a cache or a store
      features(repo, source, f("1", 4, "omu_co", "for paid"));
      expect(held(repo)).toEqual({ omu_co: "for paid" });
      features(repo, source, f("1", 3, "omu_co", "older"));
      expect(held(repo)).toEqual({ omu_co: "for paid" });
    },
  );
});

describe("while a new context's full set is awaited", () => {
  it.each([EDGE, STORE])(
    "a single feature or delete from %s leaves the held ones alone",
    (source) => {
      for (const heldBack of [false, true]) {
        const repo = new ClientFeatureRepository();
        features(repo, EDGE, f("1", 1, "omu_co", "for free"), f("2", 1, "tofu", "for free"));
        const calls = listening(repo, "omu_co", "tofu");
        repo.catchAndReleaseMode = heldBack;
        repo.notReady();

        single(repo, source, f("1", 2, "omu_co", "for paid"));
        repo.notify(SSEResultState.DeleteFeature, { id: "2", key: "tofu", version: 0 }, source);
        // the source stops for good: these go on being served, for the plan free
        repo.notify(SSEResultState.Failure, null, EDGE);
        expect(held(repo)).toEqual({ omu_co: "for free", tofu: "for free" });
        expect(calls).toEqual([]);

        features(repo, EDGE, f("1", 2, "omu_co", "for paid"));
        single(repo, EDGE, f("1", 3, "omu_co", "newer"));
        void repo.release();
        expect(held(repo)).toEqual({ omu_co: "newer" });
      }
    },
  );
});

it("an empty full set is an answer too: a single feature for the next context does not join it", () => {
  const repo = new ClientFeatureRepository();
  features(repo, EDGE);
  repo.notReady();
  single(repo, EDGE, f("1", 1, "omu_co", "for paid"));
  expect(held(repo)).toEqual({});
});

describe("a change with nothing else different", () => {
  const strategy = (value: string) => ({
    id: "s1",
    value,
    attributes: [
      {
        conditional: RolloutStrategyAttributeConditional.Equals,
        fieldName: "userkey",
        type: RolloutStrategyFieldType.String,
        values: ["kornaphat"],
      },
    ],
  });
  const noEdge = {
    poll: () => Promise.resolve(),
    clientEvaluated: () => true,
  } as unknown as EdgeService;

  it.each(ways)("of strategies in %s is evaluated, held back or not", async (_name, send) => {
    for (const heldBack of [false, true]) {
      const repo = new ClientFeatureRepository();
      const context = new ClientEvalFeatureContext(repo, noEdge).userKey("kornaphat");
      const pastry = (value: string) =>
        ({ ...f("1", 1, "kwong_pastry", "plain"), strategies: [strategy(value)] }) as FeatureState;
      features(repo, EDGE, pastry("taro"));
      let calls = 0;
      context.feature("kwong_pastry").addListener(() => calls++);
      repo.catchAndReleaseMode = heldBack;

      send(repo, EDGE, pastry("char-siu"));
      if (heldBack) expect(context.getString("kwong_pastry")).toBe("taro");
      await repo.release();

      expect(context.getString("kwong_pastry")).toBe("char-siu");
      expect(calls).toBe(1);

      send(repo, EDGE, pastry("char-siu"));
      await repo.release();
      expect(calls).toBe(1);
    }
  });

  it("of id in a full set tells a listener whose percentage it moves", () => {
    const split = (id: string) =>
      ({
        ...f(id, 1, "ling-orm", "off"),
        strategies: [{ id: "s1", percentage: 500000, value: "on", attributes: [] }],
      }) as unknown as FeatureState;
    const read = (id: string, user: string) => {
      const repo = new ClientFeatureRepository();
      features(repo, EDGE, split(id));
      return new ClientEvalFeatureContext(repo, noEdge).userKey(user).getString("ling-orm");
    };
    const user = Array.from({ length: 50 }, (_, i) => `fwend-${i}`).find(
      (u) => read("1", u) !== read("2", u),
    )!;

    const repo = new ClientFeatureRepository();
    features(repo, EDGE, split("1"));
    const seen: unknown[] = [];
    new ClientEvalFeatureContext(repo, noEdge)
      .userKey(user)
      .feature("ling-orm")
      .addListener((h) => seen.push(h.str));
    features(repo, EDGE, split("2"));
    expect(seen).toEqual([read("2", user)]);
  });
});

describe("listeners", () => {
  it("see every feature of a set, not only those before theirs", () => {
    const repo = new ClientFeatureRepository();
    features(repo, EDGE, f("1", 1, "ling", "a"), f("2", 1, "orm", "a"));
    let seen: string | undefined;
    repo.feature("ling").addListener(() => (seen = repo.getString("orm")));
    features(repo, EDGE, f("1", 2, "ling", "b"), f("2", 2, "orm", "b"));
    expect(seen).toBe("b");
  });

  it("can bring in an update while others are released, and it is not lost", async () => {
    const repo = new ClientFeatureRepository();
    repo.catchAndReleaseMode = true;
    features(repo, EDGE, f("1", 1, "ling", "a"), f("2", 1, "orm", "a"));
    let once = false;
    repo.feature("ling").addListener(() => {
      if (!once) single(repo, EDGE, f("2", 3, "orm", "c"));
      once = true;
    });
    features(repo, EDGE, f("1", 2, "ling", "b"), f("2", 2, "orm", "b"));
    await repo.release();
    expect(held(repo)).toEqual({ ling: "b", orm: "c" });
  });
});
