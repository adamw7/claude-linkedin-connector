/** The headers in which LinkedIn's answers carry the request's ID: the one its support asks for, and the one some answers have instead. */
const HEADERS = ['x-li-uuid', 'x-li-request-id'];

/**
 * What an ID may look like to be passed on, LinkedIn's or that of a proxy in front of a remote server: UUIDs, hex and the like, nothing that
 * could mislead whoever reads it in a log or, as Claude does, in a message.
 */
export const REQUEST_ID = /^[\w.:+=@/-]{1,128}$/;

/** LinkedIn's ID for the request it answered with `headers`, by which it can look up a failure. */
export function requestIdFrom(headers: Headers): string | undefined {
  return HEADERS.map((name) => headers.get(name)).find((id) => id !== null && REQUEST_ID.test(id)) ?? undefined;
}
