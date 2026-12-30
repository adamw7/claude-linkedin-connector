import { de } from './de.js';
import { en } from './en.js';
import { es } from './es.js';
import { fr } from './fr.js';
import { it } from './it.js';
import { nl } from './nl.js';
import { pl } from './pl.js';
import { pt } from './pt.js';
import type { Wording } from './types.js';

export { en } from './en.js';
export type { Reaction, Wording } from './types.js';

export const WORDINGS = { en, de, es, fr, it, nl, pl, pt } as const satisfies Record<string, Wording>;

/** The wording for a language, given as "de", "de-AT" or "de_AT"; English for one there is none for. */
export function wordingFor(language: string | undefined): Wording {
  const code = /^[a-z]{2}(?![a-z])/i.exec(language ?? '')?.[0].toLowerCase() ?? '';
  return Object.hasOwn(WORDINGS, code) ? WORDINGS[code as keyof typeof WORDINGS] : en;
}
