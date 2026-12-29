// Every SDK sends exactly the same URL for the same request, as a cache in front of FeatureHub keys on it
// (featurehub-protocol.yaml featurehub_edge.request_url).

import { InvalidConfigurationError } from "../feature_hub_config";

/** a URL without its query string, and the query string; a fragment is never sent */
export function splitUrl(url: string): [base: string, query: string] {
  const hashAt = url.indexOf("#");
  const whole = hashAt === -1 ? url : url.substring(0, hashAt);
  const queryAt = whole.indexOf("?");
  return queryAt === -1 ? [whole, ""] : [whole.substring(0, queryAt), whole.substring(queryAt + 1)];
}

/**
 * A URL as it may be logged, whatever the level: without its query, which can hold the user's context and API keys, and
 * without a user and password (featurehub-protocol.yaml featurehub_edge.request_url.in_logs). In one that is not valid,
 * or has no http:// or https://, a password can be anywhere, so nothing of it is logged.
 */
export function loggableUrl(url: string): string {
  const base = splitUrl(url)[0];
  try {
    const { protocol, origin } = new URL(base);
    if (/^https?:$/.test(protocol)) {
      const path = base.trim().replace(/^https?:[/\\]*[^/\\]*/i, "");
      // an @ there can come after a password that has a slash in it
      return path.includes("@") ? origin : origin + path;
    }
  } catch {
    // it is not valid
  }
  return "(not a valid http or https URL)";
}

/**
 * The error for a connection to a URL that could not be made. A URL parser's own has the URL in it, so if that is what
 * is wrong this is another, without it (featurehub-protocol.yaml featurehub_edge.request_url.in_logs)
 */
export function connectionFailure(url: string, e: unknown): unknown {
  try {
    new URL(url);
    return e;
  } catch {
    return new InvalidConfigurationError("the FeatureHub URL is not valid");
  }
}

/** what became of a request: an error is returned, for a function that does not have the URL to throw */
export type Fetched = { response: Response } | { error: unknown };

/**
 * fetch, whose errors can have the URL in them, and are logged. It never throws or awaits, as an error reporter can
 * record the variables of every function that an error passes through, and the URL has the API key
 * (featurehub-protocol.yaml featurehub_edge.request_url.in_logs)
 */
export function fetchUrl(doFetch: typeof fetch, url: string, init: RequestInit): Promise<Fetched> {
  const failed = (e: unknown): Fetched => {
    const cause = (e as { cause?: unknown } | undefined)?.cause;
    const input = (cause as { input?: unknown } | undefined)?.input;
    if (![e, cause, input].some((text) => String(text).includes(url))) return { error: e };
    return {
      error: new Error(`the request to ${loggableUrl(url)} failed: the URL is not valid`),
    };
  };
  try {
    return doFetch(url, init).then((response) => ({ response }), failed);
  } catch (e) {
    return Promise.resolve(failed(e));
  }
}

/** encodeURIComponent for a query: a ' is encoded too, as fetch and EventSource would send it so anyway */
export function encodeQueryComponent(value: string): string {
  return encodeURIComponent(value).replace(/'/g, "%27");
}

/**
 * A query string without tabs and line breaks, and with every character that is not valid in one encoded, a %
 * that starts no escape included. Some SDKs' HTTP libraries encode more of them than others, so all are encoded.
 */
export function sendableQuery(query: string): string {
  return query
    .replace(/[\t\n\r]/g, "")
    .replace(/%(?![0-9A-Fa-f]{2})|[^-A-Za-z0-9._~!$()*+,;=:@/?&%]/gu, encodeQueryComponent);
}

// a parameter's name, decoded; one that is not valid percent-encoding is compared as written
function parameterName(parameter: string): string {
  const name = parameter.split("=")[0]!;
  try {
    return decodeURIComponent(name.replace(/\+/g, " "));
  } catch {
    return name;
  }
}

/**
 * The parameters of a URL's own query string, each as it was written (only characters a query cannot have are
 * encoded), without empty ones or any of the given names, which the request sends itself.
 */
export function ownParameters(query: string, sent: Array<string>): Array<string> {
  return sendableQuery(query)
    .split("&")
    .filter((p) => p.length > 0 && !sent.includes(parameterName(p)));
}
