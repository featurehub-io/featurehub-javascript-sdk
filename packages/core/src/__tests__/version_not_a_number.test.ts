import { describe, expect, it } from "vitest";

import { ClientFeatureRepository } from "../client_feature_repository";
import { type FeatureState, FeatureValueType, SSEResultState } from "../models";

// featurehub-protocol.yaml encoding.feature_state.required_fields, conformance version-not-a-number
describe("a feature whose version is not a number", () => {
  const feature = (key: string, version: unknown): FeatureState =>
    ({
      id: key,
      key,
      version,
      type: FeatureValueType.String,
      value: "kwong pastry",
    }) as FeatureState;

  describe.each(["streaming", "redis-store"])("from %s", (source) => {
    it.each(["kwong", "5", NaN, {}, true])("%j is skipped in a full set", (version) => {
      const repo = new ClientFeatureRepository();
      repo.notify(SSEResultState.Features, [feature("ling", 2), feature("orm", version)], source);
      expect(repo.feature("ling").version).toBe(2);
      expect(repo.feature("orm").exists).toBe(false);
    });

    it.each(["kwong", "5"])("%j changes nothing on its own", (version) => {
      const repo = new ClientFeatureRepository();
      repo.notify(SSEResultState.Features, [feature("ling", 2)], source);
      repo.notify(SSEResultState.Feature, feature("ling", version), source);
      expect(repo.feature("ling").version).toBe(2);
    });
  });
});
