import murmurhash from "murmurhash";
import { Netmask } from "netmask";
import semver from "semver";

import { caToString, type ClientContext, contextValueToString, isoSeconds } from "./client_context";
import type { FeatureValue } from "./feature_state";
import {
  type FeatureRolloutStrategy,
  type FeatureRolloutStrategyAttribute,
  RolloutStrategyAttributeConditional,
  RolloutStrategyFieldType,
} from "./models";

export interface PercentageCalculator {
  determineClientPercentage(percentageText: string, featureId: string): number;
}

export class Murmur3PercentageCalculator implements PercentageCalculator {
  private readonly MAX_PERCENTAGE = 1000000;

  public determineClientPercentage(percentageText: string, featureId: string): number {
    const result = murmurhash.v3(percentageText + featureId, 0);
    return Math.floor((result / Math.pow(2, 32)) * this.MAX_PERCENTAGE);
  }
}

export class Applied {
  public readonly matched: boolean;
  public readonly value: FeatureValue;
  public readonly strategyId: string | undefined;
  /** the matching strategy is a percentage rollout (rollout-strategies.yaml inputs.output: split) */
  public readonly split: boolean;

  constructor(
    matched: boolean,
    value: FeatureValue,
    strategyId: string | undefined,
    split = false,
  ) {
    this.matched = matched;
    this.value = value;
    this.strategyId = strategyId;
    this.split = split;
  }
}

export interface StrategyMatcher {
  match(suppliedValue: BaseContextAttribute, attr: FeatureRolloutStrategyAttribute): boolean;
}

export interface MatcherRepository {
  findMatcher(attr: FeatureRolloutStrategyAttribute): StrategyMatcher;
}

type BaseContextAttribute = string | number | boolean | Date;

// for a type this SDK does not know, which FeatureHub may have added since (rollout-strategies.yaml matchers.unknown)
class FallthroughMatcher implements StrategyMatcher {
  match(_suppliedValue: BaseContextAttribute, _attr: FeatureRolloutStrategyAttribute): boolean {
    return false;
  }
}

// rollout-strategies.yaml matchers.BOOLEAN.to_bool: a boolean, or "true" / "false" in any case, exactly
function strictBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;

  const text = value.toLowerCase();
  return text === "true" ? true : text === "false" ? false : undefined;
}

class BooleanMatcher implements StrategyMatcher {
  match(comparedValue: BaseContextAttribute, attr: FeatureRolloutStrategyAttribute): boolean {
    const supplied = strictBoolean(comparedValue);
    // we only care about the 1st one, of those that are booleans
    const value = (attr.values ?? []).map(strictBoolean).find((v) => v !== undefined);

    if (supplied === undefined || value === undefined) return false;

    switch (attr.conditional) {
      case RolloutStrategyAttributeConditional.Equals:
        return supplied === value;
      case RolloutStrategyAttributeConditional.NotEquals:
        return supplied !== value;
      default:
        return false;
    }
  }
}

function stringValues(attrValues: Array<any> | undefined): Array<string> {
  if (attrValues === undefined) return [];

  return (attrValues || []).filter((v) => v != null).map((v) => v.toString());
}

// a search, not anchored; an invalid pattern never matches (rollout-strategies.yaml matchers.regex)
function regexMatches(pattern: string, text: string): boolean {
  try {
    return new RegExp(pattern).test(text);
  } catch (_) {
    return false;
  }
}

class StringMatcher implements StrategyMatcher {
  match(supplied: BaseContextAttribute, attr: FeatureRolloutStrategyAttribute): boolean {
    const suppliedValue = contextValueToString(supplied) ?? "";
    const vals = this.attrToStringValues(attr);

    switch (attr.conditional) {
      case RolloutStrategyAttributeConditional.Equals:
        return vals.findIndex((v) => v === suppliedValue) >= 0;
      case RolloutStrategyAttributeConditional.EndsWith:
        return vals.findIndex((v) => suppliedValue.endsWith(v)) >= 0;
      case RolloutStrategyAttributeConditional.StartsWith:
        return vals.findIndex((v) => suppliedValue.startsWith(v)) >= 0;
      case RolloutStrategyAttributeConditional.Greater:
        return vals.findIndex((v) => suppliedValue > v) >= 0;
      case RolloutStrategyAttributeConditional.GreaterEquals:
        return vals.findIndex((v) => suppliedValue >= v) >= 0;
      case RolloutStrategyAttributeConditional.Less:
        return vals.findIndex((v) => suppliedValue < v) >= 0;
      case RolloutStrategyAttributeConditional.LessEquals:
        return vals.findIndex((v) => suppliedValue <= v) >= 0;
      case RolloutStrategyAttributeConditional.NotEquals:
        return vals.findIndex((v) => v === suppliedValue) === -1;
      case RolloutStrategyAttributeConditional.Includes:
        return vals.findIndex((v) => suppliedValue.includes(v)) >= 0;
      case RolloutStrategyAttributeConditional.Excludes:
        return vals.findIndex((v) => suppliedValue.includes(v)) === -1;
      case RolloutStrategyAttributeConditional.Regex:
        return vals.some((v) => regexMatches(v, suppliedValue));
    }
  }

  // this is overridden in some descendants
  protected attrToStringValues(attr: FeatureRolloutStrategyAttribute): Array<string> {
    return stringValues(attr.values);
  }
}

// rollout-strategies.yaml matchers.iso_date_time: an ISO-8601 date, or date-time with an optional offset
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;
const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;

// year, month, day, hour, minute, second, offset hours and offset minutes
const DATE_TIME_PARTS =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?[^Z+-]*(?:Z|[+-](\d{2}):?(\d{2}))?)?$/;

/** Date rolls 2020-02-30 over to 1 March, and takes 24:00 (rollout-strategies.yaml matchers.iso_date_time.real) */
function isRealDateTime(text: string): boolean {
  const parts = DATE_TIME_PARTS.exec(text);
  if (!parts) return false;

  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = parts
    .slice(1)
    .map((p) => Number(p ?? 0)) as [number, number, number, number, number, number, number, number];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;

  return (
    day >= 1 &&
    day <= days &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59
  );
}

/**
 * A date-time, read strictly and always as UTC (rollout-strategies.yaml matchers.iso_date_time): a Date as it
 * is, or a string that is an ISO-8601 date or date-time. A date alone is midnight UTC, and a date-time without
 * an offset is UTC, never the machine's local time (which is how JavaScript's Date would read it). Anything
 * else - a number, "15/06/2020", "2020-06-15 10:00:00Z" - is not a date-time, and gives undefined.
 */
export function parseUtcDateTime(value: unknown): Date | undefined {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }

  if (typeof value !== "string") {
    return undefined;
  }

  let text = value.trim().toUpperCase();
  if (!ISO_DATE_TIME.test(text) || !isRealDateTime(text)) {
    return undefined;
  }

  if (text.includes("T") && !HAS_OFFSET.test(text)) {
    text += "Z";
  }

  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

class DateMatcher extends StringMatcher {
  override match(
    suppliedValue: BaseContextAttribute,
    attr: FeatureRolloutStrategyAttribute,
  ): boolean {
    const parsedDate = parseUtcDateTime(suppliedValue);

    return parsedDate !== undefined && super.match(parsedDate.toISOString().substring(0, 10), attr);
  }

  protected override attrToStringValues(attr: FeatureRolloutStrategyAttribute): Array<string> {
    return (attr.values || [])
      .filter((v) => v != null)
      .map((v) => (v instanceof Date ? v.toISOString().substring(0, 10) : v.toString()));
  }
}

class DateTimeMatcher extends StringMatcher {
  override match(
    suppliedValue: BaseContextAttribute,
    attr: FeatureRolloutStrategyAttribute,
  ): boolean {
    const parsedDate = parseUtcDateTime(suppliedValue);

    return parsedDate !== undefined && super.match(isoSeconds(parsedDate), attr);
  }

  // a value that is an ISO-8601 date or date-time is normalised as the supplied value is (UTC, no offset
  // meaning UTC, whole seconds), so both sides compare to the second; any other value is used as it is
  // (rollout-strategies.yaml matchers.DATETIME)
  protected override attrToStringValues(attr: FeatureRolloutStrategyAttribute): Array<string> {
    return (attr.values || [])
      .filter((v) => v != null)
      .map((v) => {
        const parsed = parseUtcDateTime(v);
        return parsed === undefined ? v.toString() : isoSeconds(parsed);
      });
  }
}

// rollout-strategies.yaml js_conversions.strict_number: a finite number, or a string that is exactly a decimal
// integer or float - no parseInt / parseFloat prefixes, exponents, hex, whitespace or Infinity
const STRICT_NUMBER = /^[+-]?[0-9]+(\.[0-9]+)?$/;

function strictNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }

  if (typeof value === "string" && STRICT_NUMBER.test(value)) {
    return Number(value);
  }

  return undefined;
}

class NumberMatcher implements StrategyMatcher {
  // values that are not numbers are ignored, as null values are (rollout-strategies.yaml matchers.NUMBER)
  private numericValues(attrValues: Array<unknown> | undefined | null): Array<number> {
    return (attrValues ?? [])
      .map((v) => strictNumber(v))
      .filter((v): v is number => v !== undefined);
  }

  match(comparedValue: BaseContextAttribute, attr: FeatureRolloutStrategyAttribute): boolean {
    // a supplied value that is not a number never matches, whatever the conditional
    const supplied = strictNumber(comparedValue);
    if (supplied === undefined) {
      return false;
    }

    const values = this.numericValues(attr.values);

    // compared as IEEE-754 doubles (2.50 is 2.5); INCLUDES, EXCLUDES, STARTS_WITH, ENDS_WITH and REGEX never
    // match a number (rollout-strategies.yaml matchers.NUMBER)
    switch (attr.conditional) {
      case RolloutStrategyAttributeConditional.Equals:
        return values.some((v) => v === supplied);
      case RolloutStrategyAttributeConditional.NotEquals:
        return !values.some((v) => v === supplied);
      case RolloutStrategyAttributeConditional.Greater:
        return values.some((v) => supplied > v);
      case RolloutStrategyAttributeConditional.GreaterEquals:
        return values.some((v) => supplied >= v);
      case RolloutStrategyAttributeConditional.Less:
        return values.some((v) => supplied < v);
      case RolloutStrategyAttributeConditional.LessEquals:
        return values.some((v) => supplied <= v);
      default:
        return false;
    }
  }
}

// rollout-strategies.yaml matchers.SEMANTIC_VERSION.version: SemVer 2.0.0 with an optional leading "v", where a
// missing minor or patch is 0; a pre-release or build needs all three parts
const SEMANTIC_VERSION =
  /^v?(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)?)?$/;

/**
 * A SemVer 2.0.0 version (rollout-strategies.yaml matchers.SEMANTIC_VERSION.version), or undefined for anything
 * else: "2" and "2.0" are 2.0.0; "1.2.3.4", "01.2.3", " 1.2.3" and "1.2.x" are not versions.
 */
export function parseSemanticVersion(text: string): semver.SemVer | undefined {
  const parts = SEMANTIC_VERSION.exec(text);
  if (parts === null) {
    return undefined;
  }

  const [, major, minor, patch, prerelease, build] = parts;
  // node-semver (not loose) also rejects numeric pre-release identifiers with leading zeros
  return (
    semver.parse(`${major}.${minor ?? 0}.${patch ?? 0}${prerelease ?? ""}${build ?? ""}`) ??
    undefined
  );
}

// a node-semver 7 range with its default options (rollout-strategies.yaml matchers.SEMANTIC_VERSION.range), or
// undefined if the value is not one
function parseSemanticRange(text: string): semver.Range | undefined {
  try {
    return new semver.Range(text);
  } catch (_) {
    return undefined;
  }
}

class SemanticVersionMatcher implements StrategyMatcher {
  match(comparedValue: BaseContextAttribute, attr: FeatureRolloutStrategyAttribute): boolean {
    // a supplied value that is not a version never matches, whatever the conditional
    const supplied = parseSemanticVersion(comparedValue.toString());
    if (supplied === undefined) {
      return false;
    }

    // values that are not versions (or, for INCLUDES and EXCLUDES, ranges) are ignored, as null values are
    const vals = stringValues(attr.values);
    const versions = () =>
      vals.map((v) => parseSemanticVersion(v)).filter((v): v is semver.SemVer => v !== undefined);
    const ranges = () =>
      vals.map((v) => parseSemanticRange(v)).filter((r): r is semver.Range => r !== undefined);
    // SemVer precedence: build metadata is ignored, and a pre-release is lower than its release
    const compared = (test: (order: number) => boolean) =>
      versions().some((v) => test(supplied.compare(v)));

    switch (attr.conditional) {
      case RolloutStrategyAttributeConditional.Equals:
        return compared((order) => order === 0);
      case RolloutStrategyAttributeConditional.NotEquals:
        return !compared((order) => order === 0);
      case RolloutStrategyAttributeConditional.Greater:
        return compared((order) => order > 0);
      case RolloutStrategyAttributeConditional.GreaterEquals:
        return compared((order) => order >= 0);
      case RolloutStrategyAttributeConditional.Less:
        return compared((order) => order < 0);
      case RolloutStrategyAttributeConditional.LessEquals:
        return compared((order) => order <= 0);
      case RolloutStrategyAttributeConditional.Includes:
        return ranges().some((r) => r.test(supplied));
      case RolloutStrategyAttributeConditional.Excludes:
        return !ranges().some((r) => r.test(supplied));
      default:
        // STARTS_WITH, ENDS_WITH and REGEX never match a version
        return false;
    }
  }
}

// an IPv4 address or block; undefined for anything else, IPv6 included
function parseNetmask(value: unknown): Netmask | undefined {
  try {
    return new Netmask(String(value));
  } catch (_) {
    return undefined;
  }
}

class IPNetworkMatcher implements StrategyMatcher {
  match(comparedVal: BaseContextAttribute, attr: FeatureRolloutStrategyAttribute): boolean {
    const ip = parseNetmask(comparedVal);
    if (ip === undefined) {
      return false;
    }

    const blocks = stringValues(attr.values).map((v) => parseNetmask(v));
    const contained = blocks.some((b) => b?.contains(ip));

    switch (attr.conditional) {
      case RolloutStrategyAttributeConditional.Equals:
      case RolloutStrategyAttributeConditional.Includes:
        return contained;
      case RolloutStrategyAttributeConditional.NotEquals:
      case RolloutStrategyAttributeConditional.Excludes:
        // nor can it be said to be outside a value that is not a block
        return !contained && !blocks.includes(undefined);
      default:
        return false;
    }
  }
}

/**
 * Whether a supplied element is of the attribute's type. One that is not is dropped, as if the context had not
 * supplied it (rollout-strategies.yaml algorithm.attributes_match).
 */
function converts(
  value: BaseContextAttribute,
  type: RolloutStrategyFieldType | undefined,
): boolean {
  switch (type) {
    case RolloutStrategyFieldType.Number:
      return strictNumber(value) !== undefined;
    case RolloutStrategyFieldType.SemanticVersion:
      return parseSemanticVersion(value.toString()) !== undefined;
    case RolloutStrategyFieldType.Date:
    case RolloutStrategyFieldType.Datetime:
      return parseUtcDateTime(value) !== undefined;
    case RolloutStrategyFieldType.Boolean:
      return strictBoolean(value) !== undefined;
    case RolloutStrategyFieldType.IpAddress:
      return parseNetmask(value) !== undefined;
    default:
      return true;
  }
}

export class MatcherRegistry implements MatcherRepository {
  findMatcher(attr: FeatureRolloutStrategyAttribute): StrategyMatcher {
    switch (attr?.type) {
      case RolloutStrategyFieldType.String:
        return new StringMatcher();
      case RolloutStrategyFieldType.SemanticVersion:
        return new SemanticVersionMatcher();
      case RolloutStrategyFieldType.Number:
        return new NumberMatcher();
      case RolloutStrategyFieldType.Date:
        return new DateMatcher();
      case RolloutStrategyFieldType.Datetime:
        return new DateTimeMatcher();
      case RolloutStrategyFieldType.Boolean:
        return new BooleanMatcher();
      case RolloutStrategyFieldType.IpAddress:
        return new IPNetworkMatcher();
      default:
        return new FallthroughMatcher();
    }
  }
}

export class ApplyFeature {
  private readonly _percentageCalculator: PercentageCalculator;
  private readonly _matcherRepository: MatcherRepository;

  constructor(percentageCalculator?: PercentageCalculator, matcherRepository?: MatcherRepository) {
    this._percentageCalculator = percentageCalculator || new Murmur3PercentageCalculator();
    this._matcherRepository = matcherRepository || new MatcherRegistry();
  }

  public apply(
    strategies: Array<FeatureRolloutStrategy> = [],
    _key: string,
    featureValueId: string,
    context?: ClientContext,
    nowMs?: number,
  ): Applied {
    if (context !== undefined && strategies.length) {
      let percentage: number | null = null;
      let percentageKey: string | null = null;
      const basePercentage = new Map<string, number>();
      const defaultPercentageKey = context.defaultPercentageKey();

      for (const strategy of strategies) {
        // a null percentage or attributes means the same as an absent one (rollout-strategies.yaml
        // decoding: null, absent and empty all mean none), and an absent percentage counts as 0
        // (algorithm.pseudocode): otherwise a strategy with neither would add NaN to the share, and no
        // later percentage strategy could match (golden_fixture.known_typescript_bugs)
        const rsi = {
          ...strategy,
          percentage: strategy.percentage ?? 0,
          attributes: strategy.attributes ?? undefined,
        };

        if (rsi.percentage !== 0 && (defaultPercentageKey || rsi.percentageAttributes?.length)) {
          const newPercentageKey = ApplyFeature.determinePercentageKey(
            context,
            rsi.percentageAttributes,
          );

          if (!basePercentage.has(newPercentageKey)) {
            basePercentage.set(newPercentageKey, 0);
          }

          const basePercentageVal = basePercentage.get(newPercentageKey)!;

          // if we have changed the key, or we have never calculated it, calculate it and set the
          // base percentage to null
          if (percentage === null || newPercentageKey !== percentageKey) {
            percentageKey = newPercentageKey;
            percentage = this._percentageCalculator.determineClientPercentage(
              percentageKey,
              featureValueId,
            );
          }

          const useBasePercentage =
            rsi.attributes === undefined || rsi.attributes.length === 0 ? basePercentageVal : 0;

          // if the percentage is lower than the user's key +
          // id of feature value then apply it
          if (percentage <= useBasePercentage + rsi.percentage!) {
            if (rsi.attributes != null && rsi.attributes.length) {
              if (this.matchAttribute(context, rsi, nowMs)) {
                return new Applied(true, rsi.value, rsi.id, true);
              }
            } else {
              return new Applied(true, rsi.value, rsi.id, true);
            }
          }

          // this was only a percentage and had no other attributes
          if ((rsi.attributes?.length || 0) === 0) {
            basePercentage.set(percentageKey, basePercentage.get(percentageKey)! + rsi.percentage!);
          }
        }

        if (
          (rsi.percentage === 0 || rsi.percentage === undefined) &&
          rsi.attributes !== undefined &&
          rsi.attributes.length > 0 &&
          this.matchAttribute(context, rsi, nowMs)
        ) {
          // nothing to do with a percentage
          return new Applied(true, rsi.value, rsi.id);
        }
      }
    }

    return new Applied(false, undefined, undefined);
  }

  public static determinePercentageKey(
    context: ClientContext,
    percentageAttributes: Array<string> | undefined | null,
  ): string {
    if (!percentageAttributes || percentageAttributes.length === 0) {
      return context.defaultPercentageKey()!;
    }

    return percentageAttributes.map((pa) => caToString(context.getAttr(pa) || "<none>")).join("$");
  }

  // nowMs: the time to evaluate at, if the caller fixed one; otherwise the clock is read
  private matchAttribute(
    context: ClientContext,
    rsi: FeatureRolloutStrategy,
    nowMs?: number,
  ): boolean {
    for (const attr of rsi.attributes || []) {
      let suppliedValues = context.getAttr(attr.fieldName!);

      if (
        suppliedValues === undefined ||
        (Array.isArray(suppliedValues) &&
          suppliedValues.length == 0 &&
          attr.fieldName!.toLowerCase() === "now")
      ) {
        switch (attr.type) {
          case RolloutStrategyFieldType.Date:
            suppliedValues = [new Date(nowMs ?? Date.now()).toISOString().substring(0, 10)];
            break;
          case RolloutStrategyFieldType.Datetime:
            suppliedValues = [isoSeconds(new Date(nowMs ?? Date.now()))];
            break;
        }
      }

      if (suppliedValues === undefined) {
        return false;
      }

      // a date-time keeps its Date for DATE and DATETIME attributes; every other matcher compares its UTC
      // ISO-8601 string (Date.toString() would give a local, locale-dependent form)
      const dateMatcher =
        attr.type === RolloutStrategyFieldType.Date ||
        attr.type === RolloutStrategyFieldType.Datetime;
      const comparedValues = (
        (Array.isArray(suppliedValues)
          ? suppliedValues
          : [suppliedValues]) as Array<BaseContextAttribute>
      )
        .map((sv) => (sv instanceof Date && !dateMatcher ? contextValueToString(sv) : sv))
        .filter((sv): sv is BaseContextAttribute => sv !== undefined && sv !== null)
        .filter((sv) => converts(sv, attr.type));

      // whatever the conditional, NOT_EQUALS and EXCLUDES included
      if (comparedValues.length === 0) {
        return false;
      }

      const matcher = this._matcherRepository.findMatcher(attr);
      const matches = (sv: BaseContextAttribute) => matcher.match(sv, attr);
      // none of the supplied values may be excluded, where the other conditionals need only one to match
      const negated =
        attr.conditional === RolloutStrategyAttributeConditional.NotEquals ||
        attr.conditional === RolloutStrategyAttributeConditional.Excludes;

      if (!(negated ? comparedValues.every(matches) : comparedValues.some(matches))) {
        return false;
      }
    }

    return true;
  }
}
