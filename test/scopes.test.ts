import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COMMENTS, COMMUNITY_SCOPES, DEFAULT_SCOPES, FEATURES, LIST_PAGES, missingScopes, PAGE_ENGAGEMENT, PAGES, PROFILE_STATISTICS, READ_PAGE_COMMENTS, READ_PAGES, refusedScope, STATISTICS } from '../src/linkedin/scopes.js';

describe('the scopes that are asked for', () => {
  // https://learn.microsoft.com/linkedin/marketing/increasing-access, of January 2027.
  const GRANTED = [
    'r_1st_connections_size', 'r_basicprofile', 'r_organization_followers', 'r_organization_social', 'r_organization_social_feed', 'rw_organization_admin',
    'w_member_social', 'w_member_social_feed', 'w_organization_social', 'w_organization_social_feed', 'r_member_profileAnalytics', 'r_member_postAnalytics',
  ];

  it('are only those the Community Management API grants, once something needs that', () => {
    expect([...COMMUNITY_SCOPES, ...FEATURES.map(({ scope }) => scope)].filter((scope) => !GRANTED.includes(scope))).toEqual([]);
    expect(DEFAULT_SCOPES).toEqual(['openid', 'profile', 'email', 'w_member_social']);
  });

  it('are missing from a sign-in only if something takes them that it has no other for', () => {
    const community = [...COMMUNITY_SCOPES, COMMENTS.scope];
    expect(missingScopes(community, DEFAULT_SCOPES)).toEqual([COMMENTS.scope]);
    expect(missingScopes(DEFAULT_SCOPES, community)).toEqual([]);
    expect(missingScopes(community, community)).toEqual([]);
    for (const granted of [['openid', 'w_member_social'], ['profile', 'w_member_social']]) expect(missingScopes(COMMUNITY_SCOPES, granted)).toEqual(['r_basicprofile']);
    expect(missingScopes(DEFAULT_SCOPES, ['openid', 'w_member_social'])).toEqual(['profile', 'email']);
    expect(missingScopes(DEFAULT_SCOPES, ['r_basicprofile'])).toEqual(['w_member_social']);
  });
});

describe('refusedScope', () => {
  const requested = ['openid', 'profile', 'email', 'w_member_social', 'w_member_social_feed', 'w_organization_social', 'w_organization_social_feed', 'r_member_postAnalytics', 'r_member_profileAnalytics', 'rw_organization_admin', 'r_organization_social', 'r_organization_social_feed', 'r_ads'];
  const refused = (scope: string, error = 'unauthorized_scope_error') =>
    refusedScope(error, `Scope &quot;${scope}&quot; is not authorized for your application`, requested);

  it('finds the scope LinkedIn would not authorize, the product that grants it and the setting that asked for it', () => {
    expect(refused('w_member_social_feed')).toEqual({ scope: 'w_member_social_feed', product: 'Community Management API', features: [COMMENTS] });
    expect(refused('w_organization_social', 'invalid_scope')).toEqual({ scope: 'w_organization_social', product: 'Community Management API', features: [PAGES] });
    expect(refused('r_member_postAnalytics')).toEqual({ scope: 'r_member_postAnalytics', product: 'Community Management API', features: [STATISTICS] });
    expect(refused('r_member_profileAnalytics')).toEqual({ scope: 'r_member_profileAnalytics', product: 'Community Management API', features: [PROFILE_STATISTICS] });
    expect(refused('rw_organization_admin')).toEqual({ scope: 'rw_organization_admin', product: 'Community Management API', features: [LIST_PAGES] });
    // One setting asks for both, also of these.
    expect(refused('w_organization_social_feed')).toEqual({ scope: 'w_organization_social_feed', product: 'Community Management API', features: [PAGE_ENGAGEMENT] });
    expect([PAGE_ENGAGEMENT.setting, PAGE_ENGAGEMENT.variable]).toEqual([PAGES.setting, PAGES.variable]);
    expect(refused('r_organization_social')).toEqual({ scope: 'r_organization_social', product: 'Community Management API', features: [READ_PAGES] });
    expect(refused('r_organization_social_feed')).toEqual({ scope: 'r_organization_social_feed', product: 'Community Management API', features: [READ_PAGE_COMMENTS] });
    expect([READ_PAGE_COMMENTS.setting, READ_PAGE_COMMENTS.variable]).toEqual([READ_PAGES.setting, READ_PAGES.variable]);
    // Part of w_member_social_feed's name, but a scope of its own.
    expect(refused('w_member_social')).toMatchObject({ scope: 'w_member_social', product: 'Community Management API' });
    for (const scope of ['openid', 'profile', 'email']) {
      expect(refused(scope)).toMatchObject({ scope, product: 'Sign In with LinkedIn using OpenID Connect' });
    }
    // Of an unknown product, nobody can say what goes with it.
    expect(refused('r_ads')).toStrictEqual({ scope: 'r_ads' });
    expect(refusedScope('unauthorized_scope_error', 'Scope "w_member_social_feed" is not authorized', requested)?.scope).toBe('w_member_social_feed');
  });

  it('knows that what is turned on needs an app that has no other product', () => {
    // Two of the settings ask for two of the scopes each.
    const features = [COMMENTS, PAGES, STATISTICS, PROFILE_STATISTICS, LIST_PAGES, READ_PAGES];
    expect(refused('w_member_social')).toStrictEqual({ scope: 'w_member_social', product: 'Community Management API', features });
    expect(refused('openid')).toStrictEqual({ scope: 'openid', product: 'Sign In with LinkedIn using OpenID Connect', conflicts: true });
    const alone = (scope: string, requested: string[]) => refusedScope('unauthorized_scope_error', `Scope "${scope}" is not authorized`, requested);
    expect(alone('r_basicprofile', [...COMMUNITY_SCOPES, COMMENTS.scope])).toStrictEqual({ scope: 'r_basicprofile', product: 'Community Management API', features: [COMMENTS] });
    expect(alone('r_basicprofile', COMMUNITY_SCOPES)).toStrictEqual({ scope: 'r_basicprofile', product: 'Community Management API', features: [] });
    expect(alone('openid', DEFAULT_SCOPES)).toStrictEqual({ scope: 'openid', product: 'Sign In with LinkedIn using OpenID Connect' });
    expect(alone('w_member_social', [...DEFAULT_SCOPES, 'r_ads'])).toStrictEqual({ scope: 'w_member_social', product: 'Share on LinkedIn' });
  });

  it('ignores other errors, and scopes the connector did not ask for', () => {
    expect(refused('w_member_social_feed', 'user_cancelled_authorize')).toBeUndefined();
    expect(refused('r_liteprofile')).toBeUndefined();
  });

  it('names the settings as the Claude Desktop extension shows them', () => {
    const manifest = JSON.parse(readFileSync('mcpb/manifest.json', 'utf8')) as {
      server: { mcp_config: { env: Record<string, string> } };
      user_config: Record<string, { title: string }>;
    };
    // Messages name a setting both ways, e.g. "Folders for local files" (LINKEDIN_FILE_DIRS).
    const labels = {
      ...Object.fromEntries(FEATURES.map((feature) => [feature.variable, feature.setting])),
      LINKEDIN_FILE_DIRS: 'Folders for local files',
      LINKEDIN_ASK_APPROVAL: 'Ask before publishing',
      LINKEDIN_REDIRECT_URI: 'Redirect URL',
    };
    for (const [variable, label] of Object.entries(labels)) {
      const key = /^\$\{user_config\.(\w+)\}$/.exec(manifest.server.mcp_config.env[variable] ?? '')?.[1];
      expect(key && manifest.user_config[key]?.title, variable).toBe(label);
    }
    expect(FEATURES.map(({ scope }) => scope)).toEqual(['w_member_social_feed', 'w_organization_social', 'w_organization_social_feed', 'r_member_postAnalytics', 'r_member_profileAnalytics', 'rw_organization_admin', 'r_organization_social', 'r_organization_social_feed']);
  });
});
