/**
 * A feature of LinkedIn's Community Management API, which a yes/no setting turns on by adding its scope. LinkedIn takes applications for
 * that product only from an app without others, so not from one with those of {@link PRODUCTS}.
 */
export interface Feature {
  scope: string;
  /** The setting's name in the Claude Desktop extension. */
  setting: string;
  /** The environment variable behind the setting. */
  variable: string;
  /** What Claude can do with it, to name it to Claude while it is off. */
  gives: string;
}

export const COMMENTS: Feature = { scope: 'w_member_social_feed', setting: 'Comments and reactions', variable: 'LINKEDIN_COMMENTS', gives: 'commenting and reacting' };
export const PAGES: Feature = { scope: 'w_organization_social', setting: 'Post as LinkedIn Pages', variable: 'LINKEDIN_PAGES', gives: 'posting, commenting and reacting as a LinkedIn Page' };
/**
 * For commenting and reacting as a Page, for which LinkedIn has a scope of its own, as it has for members ({@link COMMENTS}): {@link PAGES} is for
 * its posts alone. One setting turns on both, but a list of scopes (LINKEDIN_SCOPES) may have only that one, as those `setup` made up to 0.9.0.
 */
export const PAGE_ENGAGEMENT: Feature = { ...PAGES, scope: 'w_organization_social_feed', gives: 'commenting and reacting as a LinkedIn Page' };
export const STATISTICS: Feature = { scope: 'r_member_postAnalytics', setting: 'Post statistics', variable: 'LINKEDIN_STATISTICS', gives: "statistics of the user's posts" };
/** For how many follow the member. Apart from {@link STATISTICS}, as it would also let an app see who looked at their profile and how they were found. */
export const PROFILE_STATISTICS: Feature = {
  scope: 'r_member_profileAnalytics',
  setting: 'Profile statistics',
  variable: 'LINKEDIN_PROFILE_STATISTICS',
  gives: "the number of the user's followers",
};
/**
 * For finding Pages by name, and for the statistics of their posts. Apart from {@link PAGES}, as LinkedIn has no narrower scope for
 * it in this product: this one would also let an app change the Pages, which the connector never does.
 */
export const LIST_PAGES: Feature = {
  scope: 'rw_organization_admin',
  setting: 'List my LinkedIn Pages',
  variable: 'LINKEDIN_LIST_PAGES',
  gives: "finding the user's Pages by name, and the statistics, followers and visits of these",
};
/** For reading the posts of Pages. One setting turns on this and {@link READ_PAGE_COMMENTS}, for which LinkedIn has a scope of its own. */
export const READ_PAGES: Feature = {
  scope: 'r_organization_social',
  setting: 'Read my LinkedIn Pages',
  variable: 'LINKEDIN_READ_PAGES',
  gives: "reading a Page's posts, and the comments and reactions they get",
};
export const READ_PAGE_COMMENTS: Feature = { ...READ_PAGES, scope: 'r_organization_social_feed' };
export const FEATURES = [COMMENTS, PAGES, PAGE_ENGAGEMENT, STATISTICS, PROFILE_STATISTICS, LIST_PAGES, READ_PAGES, READ_PAGE_COMMENTS];
/** Those of them that come with the setting of another. */
const SECOND_SCOPES = [PAGE_ENGAGEMENT, READ_PAGE_COMMENTS];

/** Who signed in, from "Sign In with LinkedIn using OpenID Connect": name, email address and photo. */
const OPENID = ['openid', 'profile', 'email'];
/** Who signed in, from the Community Management API, which doesn't grant {@link OPENID}: name, headline, photo and address of the profile, but no email address. */
export const BASIC_PROFILE = 'r_basicprofile';
/** Publishing posts, which "Share on LinkedIn" grants, and the Community Management API too. */
const SHARE = 'w_member_social';

/** What is asked for when none of the {@link FEATURES} is on, of an app with the two products that LinkedIn gives to everyone. */
export const DEFAULT_SCOPES = [...OPENID, SHARE];
/**
 * What is asked for besides the scopes of the {@link FEATURES} when one of them is on: an app with their product has no other, and LinkedIn
 * refuses the whole sign-in for one scope that the app's products don't grant. https://learn.microsoft.com/linkedin/marketing/increasing-access
 * lists those of this one.
 */
export const COMMUNITY_SCOPES = [BASIC_PROFILE, SHARE];

/** Whether a sign-in with these scopes tells who it is of by {@link BASIC_PROFILE} only. */
export const hasOnlyBasicProfile = (scopes: string[]): boolean => scopes.includes(BASIC_PROFILE) && !scopes.includes('openid');

/** The scopes of `wanted` that a sign-in which was `granted` others lacks. To know who signed in, either way will do, so turning on a feature takes no new sign-in for that. */
export function missingScopes(wanted: string[], granted: string[]): string[] {
  const has = (scope: string) => granted.includes(scope);
  const knowsMember = (scope: string) => (scope === BASIC_PROFILE ? has('openid') && has('profile') : OPENID.includes(scope) && has(BASIC_PROFILE));
  return wanted.filter((scope) => !has(scope) && !knowsMember(scope));
}

const COMMUNITY_MANAGEMENT = 'Community Management API';

export interface RefusedScope {
  scope: string;
  /** The LinkedIn product that grants it, when the connector knows it. */
  product?: string;
  /** What is turned on that needs `product`, when that is the Community Management API. */
  features?: Feature[];
  /** Whether what is turned on needs the Community Management API, which an app with `product` can't have. */
  conflicts?: boolean;
}

/**
 * The scope LinkedIn refused to authorize because the app lacks the product that grants it, from the error it
 * redirects back with (`unauthorized_scope_error`, "Scope &quot;w_member_social_feed&quot; is not authorized for
 * your application"). Undefined for any other error.
 */
export function refusedScope(error: string, description: string, requested: string[]): RefusedScope | undefined {
  if (!/scope/i.test(error)) return undefined;
  // Split at anything a scope name can't contain, which also takes the quotes off, HTML-escaped or not.
  const words = new Set(description.split(/[^\w.:-]+/));
  const scope = requested.find((name) => words.has(name));
  if (scope === undefined) return undefined;
  const feature = FEATURES.find((known) => known.scope === scope);
  if (feature) return { scope, product: COMMUNITY_MANAGEMENT, features: [feature] };
  // Two of the settings ask for two scopes each.
  const features = FEATURES.filter((known) => !SECOND_SCOPES.includes(known) && requested.includes(known.scope));
  if (scope === BASIC_PROFILE || (scope === SHARE && features.length > 0)) return { scope, product: COMMUNITY_MANAGEMENT, features };
  if (scope === SHARE) return { scope, product: 'Share on LinkedIn' };
  if (OPENID.includes(scope)) return { scope, product: 'Sign In with LinkedIn using OpenID Connect', ...(features.length > 0 && { conflicts: true }) };
  return { scope };
}
