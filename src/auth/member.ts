import type { LinkedInUserInfo } from '../linkedin/client.js';
import type { MemberInfo } from './types.js';

/** What is remembered of the member LinkedIn says is signed in. */
export function memberInfo({ sub: id, name, email, locale }: LinkedInUserInfo): MemberInfo {
  return { id, name, email, language: (typeof locale === 'string' ? locale : locale?.language) || undefined };
}
