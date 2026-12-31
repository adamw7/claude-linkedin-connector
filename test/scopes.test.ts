import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { COMMENTS, FEATURES, LIST_PAGES, PAGES, PROFILE_STATISTICS, READ_PAGE_COMMENTS, READ_PAGES, refusedScope, STATISTICS } from '../src/linkedin/scopes.js';

describe('refusedScope', () => {
  const requested = ['openid', 'profile', 'email', 'w_member_social', 'w_member_social_feed', 'w_organization_social', 'r_member_postAnalytics', 'r_member_profileAnalytics', 'rw_organization_admin', 'r_organization_social', 'r_organization_social_feed', 'r_ads'];
  const refused = (scope: string, error = 'unauthorized_scope_error') =>
    refusedScope(error, `Scope &quot;${scope}&quot; is not authorized for your application`, requested);

  it('finds the scope LinkedIn would not authorize, the product that grants it and the setting that asked for it', () => {
    expect(refused('w_member_social_feed')).toEqual({ scope: 'w_member_social_feed', product: 'Community Management API', feature: COMMENTS });
    expect(refused('w_organization_social', 'invalid_scope')).toEqual({ scope: 'w_organization_social', product: 'Community Management API', feature: PAGES });
    expect(refused('r_member_postAnalytics')).toEqual({ scope: 'r_member_postAnalytics', product: 'Community Management API', feature: STATISTICS });
    expect(refused('r_member_profileAnalytics')).toEqual({ scope: 'r_member_profileAnalytics', product: 'Community Management API', feature: PROFILE_STATISTICS });
    expect(refused('rw_organization_admin')).toEqual({ scope: 'rw_organization_admin', product: 'Community Management API', feature: LIST_PAGES });
    // One setting asks for both.
    expect(refused('r_organization_social')).toEqual({ scope: 'r_organization_social', product: 'Community Management API', feature: READ_PAGES });
    expect(refused('r_organization_social_feed')).toEqual({ scope: 'r_organization_social_feed', product: 'Community Management API', feature: READ_PAGE_COMMENTS });
    expect([READ_PAGE_COMMENTS.setting, READ_PAGE_COMMENTS.variable]).toEqual([READ_PAGES.setting, READ_PAGES.variable]);
    // Part of w_member_social_feed's name, but a scope of its own.
    expect(refused('w_member_social')).toMatchObject({ scope: 'w_member_social', product: 'Share on LinkedIn' });
    for (const scope of ['openid', 'profile', 'email']) {
      expect(refused(scope)).toMatchObject({ scope, product: 'Sign In with LinkedIn using OpenID Connect' });
    }
    // Of an unknown product, nobody can say what goes with it.
    expect(refused('r_ads')).toStrictEqual({ scope: 'r_ads', product: undefined });
    expect(refusedScope('unauthorized_scope_error', 'Scope "w_member_social_feed" is not authorized', requested)?.scope).toBe('w_member_social_feed');
  });

  it('names the settings an app with the refused product would have to do without', () => {
    // One setting asks for two of the scopes.
    const conflicting = ['LINKEDIN_COMMENTS', 'LINKEDIN_PAGES', 'LINKEDIN_STATISTICS', 'LINKEDIN_PROFILE_STATISTICS', 'LINKEDIN_LIST_PAGES', 'LINKEDIN_READ_PAGES'];
    expect(refused('w_member_social')).toStrictEqual({ scope: 'w_member_social', product: 'Share on LinkedIn', conflicting });
    const alone = refusedScope('unauthorized_scope_error', 'Scope "openid" is not authorized', ['openid', 'w_member_social', 'r_ads']);
    expect(alone).toStrictEqual({ scope: 'openid', product: 'Sign In with LinkedIn using OpenID Connect' });
    expect(refused('w_member_social_feed')).not.toHaveProperty('conflicting');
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
    expect(FEATURES.map(({ scope }) => scope)).toEqual(['w_member_social_feed', 'w_organization_social', 'r_member_postAnalytics', 'r_member_profileAnalytics', 'rw_organization_admin', 'r_organization_social', 'r_organization_social_feed']);
  });
});
