import { LinkedInApiError } from '../errors.js';
import type { LinkedInBasicProfile, LinkedInClient, LinkedInUserInfo } from '../linkedin/client.js';
import { hasOnlyBasicProfile } from '../linkedin/scopes.js';
import type { MemberInfo } from './types.js';

/** What LinkedIn says of the member who is signed in, which depends on what the sign-in was granted. */
export interface MemberProfile {
  id: string;
  name?: string;
  givenName?: string;
  familyName?: string;
  email?: string;
  emailVerified?: boolean;
  pictureUrl?: string;
  headline?: string;
  profileUrl?: string;
  /** What they use LinkedIn in, such as "pt_BR", and without the country, as far as that is told apart. */
  locale?: string;
  language?: string;
}

const localeOf = (locale: LinkedInUserInfo['locale']): Pick<MemberProfile, 'locale' | 'language'> =>
  typeof locale === 'string'
    ? { locale: locale || undefined, language: locale || undefined }
    : { locale: [locale?.language, locale?.country].filter(Boolean).join('_') || undefined, language: locale?.language || undefined };

const fromUserInfo = (info: LinkedInUserInfo): MemberProfile => ({
  id: info.sub,
  name: info.name,
  givenName: info.given_name,
  familyName: info.family_name,
  email: info.email,
  emailVerified: info.email_verified,
  pictureUrl: info.picture,
  ...localeOf(info.locale),
});

const fromBasicProfile = ({ id, localizedFirstName: givenName, localizedLastName: familyName, localizedHeadline: headline, firstName, vanityName }: LinkedInBasicProfile): MemberProfile => ({
  id,
  name: [givenName, familyName].filter(Boolean).join(' ') || undefined,
  givenName,
  familyName,
  headline,
  profileUrl: vanityName && `https://www.linkedin.com/in/${encodeURIComponent(vanityName)}`,
  ...localeOf(firstName?.preferredLocale),
});

/**
 * Asks LinkedIn who is signed in, the way the `scopes` of the sign-in allow. What was granted isn't always known: of a token the user made
 * themselves, only what the connector would have asked for. So where LinkedIn refuses one way, the other is tried.
 */
export async function lookUpMember(client: LinkedInClient, scopes: string[]): Promise<MemberProfile> {
  const ways = [async () => fromUserInfo(await client.getUserInfo()), async () => fromBasicProfile(await client.getBasicProfile())] as const;
  const [first, second] = hasOnlyBasicProfile(scopes) ? [ways[1], ways[0]] : ways;
  try {
    return await first();
  } catch (error) {
    if (!(error instanceof LinkedInApiError) || error.status !== 403) throw error;
    return second().catch(() => {
      throw error;
    });
  }
}

/** What is remembered of them. */
export const memberInfo = ({ id, name, email, language }: MemberProfile): MemberInfo => ({ id, name, email, language });
