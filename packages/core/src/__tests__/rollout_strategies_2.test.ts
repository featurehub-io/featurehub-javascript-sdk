import { describe, expect, it } from "vitest";

import {
  type FeatureRolloutStrategyAttribute,
  RolloutStrategyAttributeConditional as C,
  RolloutStrategyFieldType as T,
} from "../models";
import { MatcherRegistry, parseSemanticVersion } from "../strategy_matcher";
import vectors from "./fixtures/string_vectors.json";

// rollout-strategies.yaml 2.0.0: SEMANTIC_VERSION is SemVer 2.0.0 with node-semver ranges, and NUMBER's string
// conditionals never match. The vectors are the specification's matcher_vectors for those types.
function matches(type: T, conditional: C, values: Array<unknown>, supplied: unknown): boolean {
  const attr = { conditional, type, values, fieldName: "f" } as FeatureRolloutStrategyAttribute;
  return new MatcherRegistry().findMatcher(attr).match(supplied as any, attr);
}

describe("rollout-strategies.yaml 2.0.0 matchers", () => {
  describe("STRING", () => {
    it.each(vectors.regex_vectors)("REGEX $pattern, supplied $supplied, is $result", (vector) => {
      expect(matches(T.String, C.Regex, [vector.pattern], vector.supplied)).toBe(vector.result);
    });

    it.each(vectors.unicode_vectors)(
      "does not normalise: $conditional $values, supplied $supplied, is $result",
      (vector) => {
        expect(matches(T.String, vector.conditional as C, vector.values, vector.supplied)).toBe(
          vector.result,
        );
      },
    );
  });

  describe("NUMBER", () => {
    it.each([
      [C.Equals, [1, 2], "1.0", true],
      [C.Greater, [10], "12abc", false],
      [C.Equals, [1000], "1e3", false],
      [C.Equals, ["1e3"], 1000, false],
      [C.StartsWith, [1, 2], "100.0", false],
      [C.Excludes, [1, 2], 0, false],
      [C.Equals, ["2.50"], 2.5, true],
      [C.Equals, [0.1], "0.10000000000000001", true],
      [C.NotEquals, [0.1], "0.1", false],
      [C.Equals, [0.3], 0.30000000000000004, false],
      [C.NotEquals, [1, 2], "abc", false],
    ])("%s %o, supplied %o, is %s", (conditional, values, supplied, result) => {
      expect(matches(T.Number, conditional, values, supplied)).toBe(result);
    });

    it.each([C.Includes, C.Excludes, C.StartsWith, C.EndsWith, C.Regex])(
      "never matches %s",
      (conditional) => {
        expect(matches(T.Number, conditional, [10, 1, "1", ".*"], 10)).toBe(false);
      },
    );
  });

  describe("SEMANTIC_VERSION", () => {
    it.each([
      [C.Equals, ["1.2"], "1.2", true],
      [C.Equals, ["2.0"], "2.0.0", true],
      [C.Equals, ["1.2.3"], "1.2.3-beta", false],
      [C.Greater, ["1.2"], "1.2.3-beta", true],
      [C.NotEquals, ["1.10.0", "1.2.0"], "1.10.0", false],
      [C.NotEquals, ["1.2.3"], "x.y", false],
      [C.Includes, ["^1.2.0"], "1.3.0", true],
      [C.Includes, ["^1.2.0"], "1.2.3-beta.1", false],
      [C.Includes, [">=1.2.3-beta.2"], "1.2.3-beta.10", true],
      [C.Includes, ["1.2"], "1.2.3", true],
      [C.Equals, ["1.2"], "1.2.3", false],
      [C.Excludes, ["1.x || >=3.0.0"], "2.0.0", true],
    ])("%s %o, supplied %o, is %s", (conditional, values, supplied, result) => {
      expect(matches(T.SemanticVersion, conditional, values, supplied)).toBe(result);
    });

    // as node-semver, which the specification follows
    it.each(["", " "])("takes the blank range '%s' as every release", (range) => {
      expect(matches(T.SemanticVersion, C.Includes, [range], "1.2.3")).toBe(true);
      expect(matches(T.SemanticVersion, C.Excludes, [range], "1.2.3")).toBe(false);
      expect(matches(T.SemanticVersion, C.Includes, [range], "1.2.3-beta")).toBe(false);
    });

    it("does not take a part above 9007199254740991 as a version", () => {
      const [largest, larger] = ["9007199254740991.0.0", "9007199254740992.0.0"];
      expect(matches(T.SemanticVersion, C.Equals, [largest], largest)).toBe(true);
      expect(matches(T.SemanticVersion, C.Equals, [larger], larger)).toBe(false);
    });

    it("orders pre-releases by SemVer precedence and ignores build metadata", () => {
      expect(matches(T.SemanticVersion, C.Less, ["1.2.3"], "1.2.3-beta")).toBe(true);
      expect(matches(T.SemanticVersion, C.Less, ["1.2.3-beta.10"], "1.2.3-beta.2")).toBe(true);
      expect(matches(T.SemanticVersion, C.Equals, ["1.2.3"], "v1.2.3+kwong.7")).toBe(true);
    });

    it("ignores values that are not versions or ranges", () => {
      expect(matches(T.SemanticVersion, C.NotEquals, ["orm", "ling"], "1.2.3")).toBe(true);
      expect(matches(T.SemanticVersion, C.Excludes, ["not a range ^"], "1.2.3")).toBe(true);
      expect(matches(T.SemanticVersion, C.Equals, ["01.2.3"], "1.2.3")).toBe(false);
    });

    it.each([C.StartsWith, C.EndsWith, C.Regex])("never matches %s", (conditional) => {
      expect(matches(T.SemanticVersion, conditional, ["1", ".*"], "1.2.3")).toBe(false);
    });

    it.each([
      ["2", "2.0.0"],
      ["2.1", "2.1.0"],
      ["v1.2.3", "1.2.3"],
      ["1.2.3-beta.1+chago", "1.2.3-beta.1"],
    ])("reads %o as %s", (text, version) => {
      expect(parseSemanticVersion(text)?.version).toBe(version);
    });

    it.each(["1.2.3.4", "01.2.3", "1.2.03", " 1.2.3", "1.2.x", "x.y", "", "1.2-beta", "1.2.3-01"])(
      "does not read %o as a version",
      (text) => {
        expect(parseSemanticVersion(text)).toBeUndefined();
      },
    );
  });
});
