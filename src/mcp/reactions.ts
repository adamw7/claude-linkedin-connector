import type { ReactionType } from '../linkedin/client.js';
import type { Reaction } from './wording/index.js';

/** The reactions as LinkedIn's UI names them, which the tools take and give, and as its API does. */
export const REACTIONS = {
  like: 'LIKE',
  celebrate: 'PRAISE',
  support: 'APPRECIATION',
  love: 'EMPATHY',
  insightful: 'INTEREST',
  funny: 'ENTERTAINMENT',
} as const satisfies Record<Reaction, ReactionType>;

/** `MAYBE` can't be given any more, but older posts have it. */
const NAMES = new Map<string, string>([...Object.entries(REACTIONS).map(([name, type]) => [type, name] as const), ['MAYBE', 'curious']]);

/** What the UI calls a reaction the API names; its own name for one that is new. */
export const reactionName = (type: string): string => NAMES.get(type) ?? type.toLowerCase();
