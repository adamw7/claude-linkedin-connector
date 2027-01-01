import { beforeEach, describe, expect, it } from 'vitest';
import { lookUpMember, memberInfo } from '../src/auth/member.js';
import { LinkedInClient } from '../src/linkedin/client.js';
import { COMMUNITY_SCOPES, DEFAULT_SCOPES } from '../src/linkedin/scopes.js';
import { ApiVersion } from '../src/linkedin/versions.js';
import { API_BASE, FakeLinkedIn } from './helpers/fake-linkedin.js';

let linkedin: FakeLinkedIn;
beforeEach(() => {
  linkedin = new FakeLinkedIn();
});
const lookUp = (scopes: string[]) => lookUpMember(new LinkedInClient({ accessToken: 'li-token', version: new ApiVersion(), apiBaseUrl: API_BASE, fetch: linkedin.fetch, sleep: async () => {} }), scopes);
const asked = () => linkedin.requests.map(({ method, url }) => `${method} ${url.pathname}`);

const ADA = { id: 'abc123', name: 'Ada Lovelace', givenName: 'Ada', familyName: 'Lovelace', locale: 'en_GB', language: 'en' };
const BY_OPENID = { ...ADA, email: 'ada@example.com', emailVerified: true, pictureUrl: 'https://media.licdn.com/ada.jpg' };
const BY_BASIC_PROFILE = { ...ADA, headline: 'Analyst of engines', profileUrl: 'https://www.linkedin.com/in/ada-lovelace' };

describe('who is signed in', () => {
  it('is asked the way the sign-in allows', async () => {
    expect(await lookUp(DEFAULT_SCOPES)).toEqual(BY_OPENID);
    expect(asked()).toEqual(['GET /v2/userinfo']);
    linkedin.community = true;
    linkedin.requests.length = 0;
    expect(await lookUp(COMMUNITY_SCOPES)).toEqual(BY_BASIC_PROFILE);
    expect(asked()).toEqual(['GET /v2/me']);
    expect(linkedin.requests[0]!.headers.has('linkedin-version')).toBe(false);
    expect(linkedin.requests[0]!.headers.get('x-restli-protocol-version')).toBe('2.0.0');
  });

  it('is asked the other way when LinkedIn refuses one, as what a token of the user\'s own was granted is not known', async () => {
    expect(await lookUp(COMMUNITY_SCOPES)).toEqual(BY_OPENID);
    expect(asked()).toEqual(['GET /v2/me', 'GET /v2/userinfo']);
    linkedin.community = true;
    linkedin.requests.length = 0;
    expect(await lookUp([...DEFAULT_SCOPES, 'r_basicprofile'])).toEqual(BY_BASIC_PROFILE);
    expect(asked()).toEqual(['GET /v2/userinfo', 'GET /v2/me']);
  });

  it('fails with the first refusal when both do, and at once for anything but a missing permission', async () => {
    linkedin.refuse('/v2/userinfo', 403, 'No userinfo');
    await expect(lookUp(DEFAULT_SCOPES)).rejects.toMatchObject({ status: 403, message: 'No userinfo' });
    linkedin.reset();
    linkedin.requests.length = 0;
    linkedin.refuse('/v2/userinfo', 401, 'Revoked');
    await expect(lookUp(DEFAULT_SCOPES)).rejects.toMatchObject({ status: 401, message: 'Revoked' });
    expect(asked()).toEqual(['GET /v2/userinfo']);
  });

  it('may be only an ID', async () => {
    linkedin.on('/v2/me', () => Response.json({ id: 'abc123' }));
    expect(await lookUp(COMMUNITY_SCOPES)).toEqual({ id: 'abc123' });
    linkedin.reset();
    linkedin.on('/v2/me', () => Response.json({ id: 'abc123', localizedLastName: 'Lovelace', vanityName: 'ada/łovelace' }));
    expect(await lookUp(COMMUNITY_SCOPES)).toEqual({ id: 'abc123', name: 'Lovelace', familyName: 'Lovelace', profileUrl: 'https://www.linkedin.com/in/ada%2F%C5%82ovelace' });
    for (const [locale, known] of [['de-DE', { locale: 'de-DE', language: 'de-DE' }], ['', {}], [{ country: 'AT' }, { locale: 'AT' }]] as const) {
      linkedin.reset();
      linkedin.on('/v2/userinfo', () => Response.json({ sub: 'abc123', locale }));
      expect(await lookUp(DEFAULT_SCOPES)).toEqual({ id: 'abc123', ...known });
    }
  });

  it('is remembered by what the connector needs again', () => {
    expect(memberInfo(BY_OPENID)).toEqual({ id: 'abc123', name: 'Ada Lovelace', email: 'ada@example.com', language: 'en' });
  });
});
