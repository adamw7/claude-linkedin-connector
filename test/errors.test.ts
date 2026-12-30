import { describe, expect, it } from 'vitest';
import { REAUTH_HINT } from '../src/auth/local-auth.js';
import { ConfigError, explained, LinkedInApiError, linkedInRequestId, LinkedInOAuthError, NotAuthenticatedError, sentence, UnconfirmedError, UserInputError } from '../src/errors.js';
import { describeError, errorKind, errorResult } from '../src/mcp/errors.js';
import { FetchError } from '../src/net/safe-fetch.js';
import { fetchFailed } from './helpers/fake-linkedin.js';

describe('sentence', () => {
  it('ends text with exactly one full stop', () => {
    expect(sentence('Scope not authorized')).toBe('Scope not authorized.');
    expect(sentence('Scope not authorized.')).toBe('Scope not authorized.');
    expect(sentence('')).toBe('.');
    // One in the middle doesn't end it.
    expect(sentence('No access. Ask an admin')).toBe('No access. Ask an admin.');
  });

  it.each(['Slow down!', 'Is that your post?', 'Try again later…'])('leaves the mark that ends "%s"', (text) => {
    expect(sentence(text)).toBe(text);
  });

  it('puts the full stop before no line break or space', () => {
    expect(sentence('Bad gateway\n')).toBe('Bad gateway.');
    expect(sentence('Bad gateway. \r\n')).toBe('Bad gateway.');
  });
});

describe('describeError', () => {
  it('passes through messages written for the user', () => {
    for (const error of [
      new NotAuthenticatedError('Sign in first.'),
      new UserInputError('Text is too long.'),
      new ConfigError('Missing LINKEDIN_CLIENT_ID.'),
      new FetchError('The image URL points to a private address.'),
      new UnconfirmedError('LinkedIn did not answer in time. The post may have been published anyway.'),
    ]) {
      expect(describeError(error, 'local')).toBe(error.message);
    }
  });

  it('tells local users to sign in again and remote users to reconnect', () => {
    const error = new LinkedInApiError(401, 'Revoked');
    expect(describeError(error, 'local')).toBe(
      'LinkedIn rejected the access token (it has expired or been revoked). To sign in again, run the linkedin_login tool with force: true. ' +
        'If LINKEDIN_ACCESS_TOKEN is set, replace it with a fresh token instead.',
    );
    expect(describeError(error, 'local')).toContain(REAUTH_HINT);
    expect(describeError(error, 'remote')).toMatch(/Disconnect and reconnect/);
    expect(describeError(new LinkedInApiError(403, 'Not enough permissions'), 'remote')).toMatch(
      /^LinkedIn denied permission for this action: Not enough permissions\. .*Disconnect and reconnect/,
    );
  });

  it('explains API version and rate-limit errors', () => {
    expect(describeError(new LinkedInApiError(426, 'Version not active'), 'local')).toBe(
      'LinkedIn accepts none of the API versions the connector tried: Version not active. Check the clock of the computer the connector runs on ' +
        'and update the connector to its latest release, or set LINKEDIN_API_VERSION to a version LinkedIn supports (YYYYMM).',
    );
    expect(describeError(new LinkedInApiError(429, 'Slow down', { retryAfter: 'Fri, 25 Dec 2026 12:00:30 GMT' }), 'local')).toBe(
      "LinkedIn's rate limit was reached. Try again after Fri, 25 Dec 2026 12:00:30 GMT.",
    );
    // Starting and ending with digits doesn't make a date a number of seconds.
    expect(describeError(new LinkedInApiError(429, 'Slow down', { retryAfter: '2026-12-25 12:00:30' }), 'local')).toBe(
      "LinkedIn's rate limit was reached. Try again after 2026-12-25 12:00:30.",
    );
    expect(describeError(new LinkedInApiError(429, 'Slow down'), 'local')).toBe(
      "LinkedIn's rate limit was reached. Try again in a few minutes. If that doesn't help, today's requests are used up: LinkedIn counts them anew from midnight UTC.",
    );
  });

  it.each([
    ['1', '1 second'],
    ['30', '30 seconds'],
    ['89', '89 seconds'],
    ['90', 'about 2 minutes'],
    ['300', 'about 5 minutes'],
    ['5340', 'about 89 minutes'],
    ['5341', 'about 2 hours'],
    ['86400', 'about 24 hours'],
  ])('says how long a rate limit of %s seconds lasts in words', (retryAfter, wait) => {
    expect(describeError(new LinkedInApiError(429, 'Slow down', { retryAfter }), 'local')).toBe(`LinkedIn's rate limit was reached. Try again in ${wait}.`);
  });

  it('never calls a request LinkedIn accepted rejected', () => {
    expect(describeError(new LinkedInApiError(201, 'LinkedIn accepted the post but did not return its ID.'), 'local')).toBe(
      'LinkedIn accepted the post but did not return its ID.',
    );
    expect(describeError(new LinkedInApiError(399, 'Unexpected answer.'), 'remote')).toBe('Unexpected answer.');
    expect(describeError(new LinkedInApiError(400, 'Bad request'), 'local')).toBe('LinkedIn rejected the request (HTTP 400): Bad request.');
  });

  it('distinguishes server errors from other rejections', () => {
    expect(describeError(new LinkedInApiError(503, 'Unavailable'), 'local')).toBe(
      'LinkedIn had an internal problem (HTTP 503): Unavailable. Try again in a moment.',
    );
    // A trailing period is not doubled.
    expect(describeError(new LinkedInApiError(422, 'Bad field.'), 'local')).toBe('LinkedIn rejected the request (HTTP 422): Bad field.');
  });

  it('describes OAuth failures, timeouts and anything else', () => {
    expect(describeError(new LinkedInOAuthError('invalid_grant', 'Code expired'), 'local')).toBe(
      'LinkedIn sign-in failed: invalid_grant: Code expired',
    );
    expect(describeError(new DOMException('timed out', 'TimeoutError'), 'local')).toBe('LinkedIn did not respond in time. Try again.');
    expect(describeError(new DOMException('aborted', 'AbortError'), 'local')).toBe('LinkedIn did not respond in time. Try again.');
    const offline = fetchFailed('ENOTFOUND');
    expect(describeError(offline, 'local')).toBe('Could not reach LinkedIn (ENOTFOUND). Check the internet connection and try again.');
    expect(describeError(new TypeError('fetch failed'), 'local')).toBe('Could not reach LinkedIn. Check the internet connection and try again.');
    const brokenOff = new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    expect(describeError(brokenOff, 'local')).toBe('Could not reach LinkedIn (UND_ERR_SOCKET). Check the internet connection and try again.');
    expect(describeError(new Error('terminated'), 'local')).toBe('Unexpected error: terminated');
    expect(describeError(new Error('boom'), 'local')).toBe('Unexpected error: boom');
    expect(describeError('plain string', 'local')).toBe('Unexpected error: plain string');
  });
});

describe("LinkedIn's ID for a request that failed", () => {
  const SUPPORT = " LinkedIn's support can look this request up by its ID: li-1.";
  const failed = (status: number) => new LinkedInApiError(status, 'Oops', { requestId: 'li-1' });

  it('is given to the user where the failure is LinkedIn’s or can’t be explained', () => {
    expect(describeError(failed(201), 'local')).toBe(`Oops${SUPPORT}`);
    expect(describeError(failed(400), 'local')).toBe(`LinkedIn rejected the request (HTTP 400): Oops.${SUPPORT}`);
    expect(describeError(failed(500), 'local')).toBe(`LinkedIn had an internal problem (HTTP 500): Oops. Try again in a moment.${SUPPORT}`);
    expect(describeError(failed(403), 'remote')).toBe(`${describeError(new LinkedInApiError(403, 'Oops'), 'remote')}${SUPPORT}`);
    expect(describeError(new UnconfirmedError('It may be there.', { cause: failed(504) }), 'local')).toBe(`It may be there.${SUPPORT}`);
  });

  it('is left out where the user can fix it', () => {
    for (const status of [401, 426, 429]) expect(describeError(failed(status), 'local')).toBe(describeError(new LinkedInApiError(status, 'Oops'), 'local'));
    expect(describeError(new UserInputError('Not your post.', { cause: failed(403) }), 'local')).toBe('Not your post.');
  });

  it('is found in the causes of an error, too', () => {
    expect(linkedInRequestId(failed(500))).toBe('li-1');
    expect(linkedInRequestId(new LinkedInOAuthError('server_error', undefined, 500, 'li-2'))).toBe('li-2');
    expect(linkedInRequestId(new UserInputError('Not your post.', { cause: failed(403) }))).toBe('li-1');
    expect(linkedInRequestId(new UserInputError('Too long.'))).toBeUndefined();
    expect(linkedInRequestId(undefined)).toBeUndefined();
    const loop = new Error('again');
    loop.cause = loop;
    expect(linkedInRequestId(loop)).toBeUndefined();
  });
});

describe('errorKind', () => {
  it("names a failure without its message, which can quote the tool's arguments", () => {
    expect(errorKind(new FetchError('Refusing to fetch from 10.0.0.1: it is a private or reserved address.'))).toBe('FetchError');
    expect(errorKind(new FetchError('Fetching https://cdn.example/a.png?X-Amz-Signature=abc failed with HTTP 403.', 'HTTP 403'))).toBe('FetchError: HTTP 403');
    expect(errorKind(new UserInputError('Could not find a LinkedIn post in "my draft".'))).toBe('UserInputError');
    expect(errorKind(new NotAuthenticatedError('Sign in first.'))).toBe('NotAuthenticatedError');
    expect(errorKind(new DOMException('timed out', 'TimeoutError'))).toBe('TimeoutError');
    expect(errorKind(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBe('TypeError');
    expect(errorKind('plain string')).toBe('string');
  });

  it("keeps LinkedIn's status and error codes, and the network error's code", () => {
    const denied = new LinkedInApiError(403, 'Not enough permissions to access: urn:li:share:1', { code: 'ACCESS_DENIED', serviceErrorCode: 100 });
    expect(errorKind(denied)).toBe('LinkedInApiError: HTTP 403 ACCESS_DENIED (service error 100)');
    expect(errorKind(new LinkedInApiError(502, 'Bad gateway'))).toBe('LinkedInApiError: HTTP 502');
    expect(errorKind(new LinkedInOAuthError('invalid_grant', 'Code expired'))).toBe('LinkedInOAuthError: invalid_grant');
    const offline = fetchFailed('ENOTFOUND', 'getaddrinfo ENOTFOUND api.linkedin.com');
    expect(errorKind(offline)).toBe('TypeError: fetch failed (ENOTFOUND)');
    expect(errorKind(new TypeError('fetch failed'))).toBe('TypeError: fetch failed');
    const brokenOff = new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    expect(errorKind(brokenOff)).toBe('TypeError: terminated (UND_ERR_SOCKET)');
  });

  it('names what LinkedIn answered when it may have published something anyway', () => {
    const gateway = new LinkedInApiError(504, 'Gateway Timeout', { code: 'GATEWAY_TIMEOUT' });
    expect(errorKind(new UnconfirmedError('The post "Our Q3 results" may have been published.', { cause: gateway }))).toBe(
      'UnconfirmedError: LinkedInApiError: HTTP 504 GATEWAY_TIMEOUT',
    );
    expect(errorKind(new UnconfirmedError('x', { cause: new DOMException('timed out', 'TimeoutError') }))).toBe('UnconfirmedError: TimeoutError');
  });

  it('names what LinkedIn answered when the connector explains it to the user, as that is no mistake of theirs', () => {
    const denied = new LinkedInApiError(403, 'Not enough permissions', { code: 'ACCESS_DENIED' });
    expect(errorKind(explained(denied, 'LinkedIn didn\'t let you edit "Our Q3 results".'))).toBe('UserInputError: LinkedInApiError: HTTP 403 ACCESS_DENIED');
  });
});

describe('errorResult', () => {
  it('wraps the description in an MCP error result', () => {
    expect(errorResult(new UserInputError('Nope.'), 'remote')).toEqual({ isError: true, content: [{ type: 'text', text: 'Nope.' }] });
  });
});

describe('error classes', () => {
  it('carry their names and details', () => {
    const api = new LinkedInApiError(400, 'Bad', { code: 'INVALID', serviceErrorCode: 100 });
    expect(api).toBeInstanceOf(Error);
    expect(api.name).toBe('LinkedInApiError');
    expect(api.details).toEqual({ code: 'INVALID', serviceErrorCode: 100 });
    expect(new LinkedInApiError(500, 'x').details).toEqual({});

    expect(new LinkedInOAuthError('access_denied').message).toBe('access_denied');
    expect(new LinkedInOAuthError('access_denied', 'User said no').message).toBe('access_denied: User said no');
    expect(new NotAuthenticatedError('x').name).toBe('NotAuthenticatedError');
    expect(new UserInputError('x').name).toBe('UserInputError');
    expect(new ConfigError('x').name).toBe('ConfigError');
    const cause = new Error('timed out');
    expect(new UnconfirmedError('x', { cause })).toMatchObject({ name: 'UnconfirmedError', cause });
  });
});

describe('NotAuthenticatedError', () => {
  it('says why, why the last sign-in failed, and what to do, and can leave the last out', () => {
    const error = new NotAuthenticatedError('Not signed in.', { lastFailure: 'It timed out.', hint: 'Sign in.' });
    expect(error.message).toBe('Not signed in. The last sign-in attempt failed: It timed out. Sign in.');
    expect(error.explanation).toBe('Not signed in. The last sign-in attempt failed: It timed out.');
    expect(new NotAuthenticatedError('Not signed in.', { hint: 'Sign in.' }).explanation).toBe('Not signed in.');
  });
});
