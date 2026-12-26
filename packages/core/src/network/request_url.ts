// Every SDK sends exactly the same URL for the same request, as a cache in front of FeatureHub keys on it
// (featurehub-protocol.yaml featurehub_edge.request_url).

/** a URL without its query string, and the query string; a fragment is never sent */
export function splitUrl(url: string): [base: string, query: string] {
  const hashAt = url.indexOf("#");
  const whole = hashAt === -1 ? url : url.substring(0, hashAt);
  const queryAt = whole.indexOf("?");
  return queryAt === -1 ? [whole, ""] : [whole.substring(0, queryAt), whole.substring(queryAt + 1)];
}

/**
 * A URL as it may be logged, whatever the level: without its query, which can hold the user's context and API keys, and
 * without a user and password (featurehub-protocol.yaml featurehub_edge.request_url.in_logs)
 */
export function loggableUrl(url: string): string {
  return splitUrl(url)[0].replace(/^([^/]*\/\/)[^/]*@/, "$1");
}

/** fetch, whose errors can have the URL in them, and are logged */
export async function fetchUrl(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await doFetch(url, init);
  } catch (e) {
    const cause = (e as { cause?: unknown } | undefined)?.cause;
    const input = (cause as { input?: unknown } | undefined)?.input;
    if (![e, cause, input].some((text) => String(text).includes(url))) throw e;
    throw new Error(`the request to ${loggableUrl(url)} failed: the URL is not valid`);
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
