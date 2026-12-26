/** The headers in which LinkedIn's answers carry the request's ID: the one its support asks for, and the one some answers have instead. */
const HEADERS = ['x-li-uuid', 'x-li-request-id'];

/** What an ID may look like to be passed on: it ends up in logs and in messages Claude reads, and a proxy may have written it. */
const REQUEST_ID = /^[\w.:+=@/-]{1,128}$/;

/** LinkedIn's ID for the request it answered with `headers`, by which it can look up a failure. */
export function requestIdFrom(headers: Headers): string | undefined {
  return HEADERS.map((name) => headers.get(name)).find((id) => id !== null && REQUEST_ID.test(id)) ?? undefined;
}
