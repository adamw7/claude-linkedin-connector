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
export const FEATURES = [COMMENTS, PAGES, STATISTICS, PROFILE_STATISTICS, LIST_PAGES, READ_PAGES, READ_PAGE_COMMENTS];

const SIGN_IN = 'Sign In with LinkedIn using OpenID Connect';
/** The product a LinkedIn app needs for each scope the connector asks for by default; for those of a feature, it is the Community Management API. */
const PRODUCTS: Record<string, string> = { openid: SIGN_IN, profile: SIGN_IN, email: SIGN_IN, w_member_social: 'Share on LinkedIn' };

export interface RefusedScope {
  scope: string;
  /** The LinkedIn product that grants it, when the connector knows it. */
  product?: string;
  /** The setting that asked for it, when it is optional. */
  feature?: Feature;
  /** The variables of the settings that are on but need the Community Management API, when `product` is one that LinkedIn may not add to an app with that. */
  conflicting?: string[];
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
  if (feature) return { scope, product: 'Community Management API', feature };
  const product = PRODUCTS[scope];
  const variables = new Set(FEATURES.filter((known) => requested.includes(known.scope)).map(({ variable }) => variable));
  return { scope, product, ...(product !== undefined && variables.size > 0 && { conflicting: [...variables] }) };
}
