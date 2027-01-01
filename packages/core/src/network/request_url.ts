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

/** as a URL parser reads it: without tabs and line breaks, nor the control characters and spaces before it */
function asParsed(url: string): string {
  return url.replace(/[\t\r\n]/g, "").replace(/^[\0- ]+/, "");
}

/**
 * Refuses a host name with a % in it, as a parser would decode it: only an IPv6 address, in brackets, can have one
 * (featurehub-protocol.yaml featurehub_edge.request_url.host_name_escapes)
 */
function refuseEscapedHost(url: string): void {
  // a parser takes a backslash for a /
  const authority =
    /^(?:[a-z][a-z0-9+.-]*:[\\/]*|[\\/]{2,})([^\\/?#]*)/i.exec(asParsed(url))?.[1] ?? "";
  const host = authority.substring(authority.lastIndexOf("@") + 1);
  if (!host.startsWith("[") && host.includes("%")) {
    throw new InvalidConfigurationError("the FeatureHub URL is not valid");
  }
}

/** new URL, which also refuses a host name with a % in it */
export function parseUrl(url: string): URL {
  const parsed = new URL(url);
  // a data: URL, say, has no host name, and can have a % anywhere
  if (parsed.hostname) refuseEscapedHost(url);
  return parsed;
}

/**
 * Throws if a request cannot be made to the URL. One with no scheme is left to fetch or EventSource: in a browser it is
 * relative to the page, and elsewhere they refuse it.
 */
export function checkRequestUrl(url: string): void {
  if (/^[a-z][a-z0-9+.-]*:/i.test(asParsed(url))) parseUrl(url);
  else refuseEscapedHost(url);
}

/**
 * A URL as it may be logged, whatever the level: only its scheme, host and port. Its query can hold the user's context and
 * API keys, and its path the rest of a password that has a slash in it, as in http://user:1/rest@host
 * (featurehub-protocol.yaml featurehub_edge.request_url.in_logs). In one that is not valid, or has no http:// or https://,
 * a password can be anywhere, so nothing of it is logged.
 */
export function loggableUrl(url: string): string {
  try {
    const { protocol, origin } = parseUrl(splitUrl(url)[0]);
    if (/^https?:$/.test(protocol)) return origin;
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
    parseUrl(url);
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
    checkRequestUrl(url);
  } catch (e) {
    return Promise.resolve({ error: connectionFailure(url, e) });
  }
  try {
    return doFetch(url, init).then((response) => ({ response }), failed);
  } catch (e) {
    return Promise.resolve(failed(e));
  }
}

/** The work, or a failure as soon as it is aborted, as an application's fetch need not take any notice of the signal */
export function unlessAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("the request took too long, or is no longer needed"));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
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
