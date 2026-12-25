import { describe, expect, it } from "vitest";

import type { ClientContext, ContextAttribute } from "../client_context";
import type { FeatureRolloutStrategy } from "../models";
import { ApplyFeature } from "../strategy_matcher";

// what the golden fixture does not cover: rollout-strategies.yaml algorithm.attributes_match, js_to_string and
// the values an implementation should not throw on
const matches = (type: string, conditional: string, values: unknown, supplied: unknown) =>
  new ApplyFeature().apply(
    [
      { id: "kwong", value: true, attributes: [{ fieldName: "shop", type, conditional, values }] },
    ] as unknown as FeatureRolloutStrategy[],
    "kwong_pastry",
    "fv1",
    {
      getAttr: () => supplied as ContextAttribute,
      defaultPercentageKey: () => undefined,
    } as unknown as ClientContext,
  ).matched;

describe("matching what the context supplies", () => {
  it("matches false, 0 and an empty string", () => {
    expect(matches("BOOLEAN", "EQUALS", [false], false)).toBe(true);
    expect(matches("NUMBER", "EQUALS", [0], 0)).toBe(true);
    expect(matches("STRING", "EQUALS", [""], "")).toBe(true);
  });

  it("compares numbers and booleans with a STRING attribute as strings", () => {
    expect(matches("STRING", "EQUALS", ["5"], 5)).toBe(true);
    expect(matches("STRING", "STARTS_WITH", ["5"], 52)).toBe(true);
    expect(matches("STRING", "EQUALS", ["true"], true)).toBe(true);
  });

  it("needs every value for NOT_EQUALS and EXCLUDES, and any for the rest", () => {
    expect(matches("STRING", "EXCLUDES", ["ling"], ["ling", "orm"])).toBe(false);
    expect(matches("STRING", "EXCLUDES", ["ling"], ["fiona", "orm"])).toBe(true);
    expect(matches("STRING", "NOT_EQUALS", ["ling"], ["orm", "ling"])).toBe(false);
    expect(matches("STRING", "EQUALS", ["ling"], ["orm", "ling"])).toBe(true);
  });

  it("treats null values as an empty list", () => {
    expect(matches("STRING", "NOT_EQUALS", null, "ling")).toBe(true);
    expect(matches("STRING", "EQUALS", null, [])).toBe(false);
  });

  it("does not match, or throw, on an invalid pattern or address", () => {
    expect(matches("STRING", "REGEX", ["("], "tofu")).toBe(false);
    expect(matches("STRING", "REGEX", ["(", "of"], "tofu")).toBe(true);
    expect(matches("IP_ADDRESS", "INCLUDES", ["10.0.0.0/8"], "::1")).toBe(false);
    expect(matches("IP_ADDRESS", "EXCLUDES", ["10.0.0.0/8"], "::1")).toBe(false);
    expect(matches("IP_ADDRESS", "INCLUDES", ["char-siu", "10.0.0.0/8"], "10.1.1.1")).toBe(true);
  });

  // rollout-strategies.yaml SEMANTIC_VERSION.range
  it.each([
    ["^1.2+build", "1.3.0", true],
    ["^1.2+build", "2.0.0", false],
    ["* || >=1.2.3-beta", "1.2.3-beta", false],
    [">=0.0.0 || >=1.2.3-beta", "1.2.3-beta", false],
    [">=1.2.3-beta || ^3.0.0", "1.2.3-beta", true],
  ])("the range %s includes %s: %s", (range, version, expected) => {
    expect(matches("SEMANTIC_VERSION", "INCLUDES", [range], version)).toBe(expected);
  });
});
