import { ErrorCode, type EvaluationContext } from "@openfeature/core";
import {
  type ContextAttribute,
  StrategyAttributeWellKnownNames,
} from "featurehub-javascript-core-sdk";

/**
 * fhubWhenActive is withdrawn (featurehub-protocol.yaml 1.3.0): the Edge API still lists it as a well-known
 * name, but a context key of that name is an ordinary one, passed through unchanged
 */
const FHUB_WHEN_ACTIVE = StrategyAttributeWellKnownNames.FhubWhenActive.toLowerCase();

export type { ContextAttribute } from "featurehub-javascript-core-sdk";

export interface MappedContext {
  /** FeatureHub's user key (OpenFeature `targetingKey`). */
  userkey?: string;
  /** All remaining context attributes, keyed by FeatureHub attribute key. */
  attributes: Record<string, ContextAttribute>;
}

/**
 * The well-known attribute keys, recognised case-insensitively and written lowercase: exactly the Edge API's
 * StrategyAttributeWellKnownNames (featurehub-protocol.yaml encoding.evaluation_context), less the user key,
 * which targetingKey supplies, and fhubWhenActive, which is an ordinary key.
 */
const WELL_KNOWN_KEYS = new Set(
  Object.values(StrategyAttributeWellKnownNames)
    .map((k) => k.toLowerCase())
    .filter((k) => k !== "userkey" && k !== FHUB_WHEN_ACTIVE),
);

/** Raised when an OpenFeature context contains a value FeatureHub cannot represent. */
export class InvalidContextError extends Error {
  readonly key: string;
  /** OpenFeature's, which its SDKs report for an initialisation that fails with this */
  readonly code = ErrorCode.INVALID_CONTEXT;
  constructor(key: string, message?: string) {
    super(
      message ??
        `Context attribute '${key}' is an object or contains nested objects; FeatureHub attributes must be strings, numbers, booleans, date-times, or lists of those.`,
    );
    this.name = "InvalidContextError";
    this.key = key;
  }
}

/**
 * Raised for a context of another user, with a server-evaluated key: a provider is for one user only
 * (featurehub-protocol.yaml providers.context_change.single_context.one_user).
 */
export class AnotherUserError extends InvalidContextError {
  constructor() {
    super(
      "targetingKey",
      "A provider with a server-evaluated API key is for one user, and this context is another's: to sign in, sign " +
        "out or change to another user, close this provider and create a new one.",
    );
    this.name = "AnotherUserError";
  }
}

/** The user a context is for: undefined is an anonymous one. */
export function contextUser(context: EvaluationContext | undefined): string | undefined {
  return mapEvaluationContext(context).userkey || undefined;
}

/**
 * Raised when the features for a context are not held: they have not arrived in time, or can no longer be
 * fetched. A server-evaluated key has one active context, whose features Edge evaluates, and no other
 * context's are ever used in their place.
 */
export class ContextNotReadyError extends Error {
  constructor(message = "The features for this evaluation context have not arrived yet.") {
    super(message);
    this.name = "ContextNotReadyError";
  }
}

/** True when the API key is client-evaluated (FeatureHub marks these with a `*`). */
export function isClientEvaluatedKey(apiKey: string): boolean {
  return apiKey.includes("*");
}

type ContextValue = string | number | boolean | Date;

function isValue(v: unknown): v is ContextValue {
  return (
    typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v instanceof Date
  );
}

function isAllowedList(v: unknown): v is Array<ContextValue> {
  return Array.isArray(v) && v.every(isValue);
}

/**
 * Maps an OpenFeature EvaluationContext onto FeatureHub's context model
 * (featurehub-protocol.yaml encoding.evaluation_context):
 *
 * - `targetingKey` (or `userkey`) maps to FeatureHub's `userkey`.
 * - The well-known keys (`device`, `country`, `platform`, `session`, `version`) are recognised
 *   case-insensitively and written lowercase.
 * - Everything else passes through as a custom attribute, its case preserved.
 * - Values are strings, numbers, booleans or date-times (a `Date`), or lists of those; null values are
 *   skipped. A date-time is sent to FeatureHub as UTC ISO-8601 to the second.
 *
 * @throws InvalidContextError when a value cannot be represented (an object, or a list holding one).
 */
export function mapEvaluationContext(context: EvaluationContext | undefined): MappedContext {
  const attributes: Record<string, ContextAttribute> = {};
  let userkey: string | undefined;

  if (context) {
    for (const [key, value] of Object.entries(context)) {
      if (value === undefined || value === null) {
        continue;
      }
      const lower = key.toLowerCase();
      if (lower === "targetingkey" || lower === "userkey") {
        userkey = String(value);
      } else if (isValue(value) || isAllowedList(value)) {
        attributes[WELL_KNOWN_KEYS.has(lower) ? lower : key] = value as ContextAttribute;
      } else {
        throw new InvalidContextError(key);
      }
    }
  }

  return { userkey, attributes };
}

/** Builds a FeatureHub `ContextRecord` (for the SDK's context API) from an OpenFeature EvaluationContext. */
export function toContextRecord(
  context: EvaluationContext | undefined,
): Record<string, ContextAttribute> {
  const { userkey, attributes } = mapEvaluationContext(context);
  return userkey === undefined ? { ...attributes } : { userkey, ...attributes };
}

/**
 * A stable signature of a mapped context, used only to detect context changes
 * (it is never sent anywhere, so it deliberately does not reproduce the
 * `x-featurehub` wire format — the SDK builds that from the context itself).
 */
export function contextSignature(context: EvaluationContext | undefined): string {
  const { userkey, attributes } = mapEvaluationContext(context);

  // JSON keeps the types and the list boundaries: ["a,b"] is not ["a", "b"], nor 1 "1"
  const json = (v: unknown) => (v instanceof Date ? { date: v.toISOString() } : v);
  const entries: Array<[string, unknown]> = Object.entries(attributes).map(([key, value]) => [
    key,
    Array.isArray(value) ? value.map(json) : json(value),
  ]);
  if (userkey !== undefined) {
    entries.push(["userkey", userkey]);
  }

  return JSON.stringify(entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}
