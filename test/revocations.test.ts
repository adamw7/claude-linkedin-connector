import { describe, expect, it } from 'vitest';
import { Revocations } from '../src/remote/revocations.js';

describe('Revocations', () => {
  it('knows a token by all of what identifies it', () => {
    const revocations = new Revocations(() => 100);
    revocations.add(['client', 1, 'li-token'], 200);
    expect(revocations.has(['client', 1, 'li-token'])).toBe(true);
    for (const other of [['client', 2, 'li-token'], ['other', 1, 'li-token'], ['client', 1, 'li-token-2']]) expect(revocations.has(other)).toBe(false);
  });

  it('forgets tokens once they have expired', () => {
    let now = 100;
    const revocations = new Revocations(() => now);
    revocations.add(['a'], 200);
    now = 200;
    revocations.add(['b'], 300);
    expect(revocations.has(['a'])).toBe(true);
    now = 201;
    revocations.add(['c'], 300);
    expect([['a'], ['b'], ['c']].map((token) => revocations.has(token))).toEqual([false, true, true]);
  });

  it('forgets the oldest beyond 10,000', () => {
    const revocations = new Revocations(() => 100);
    for (let n = 0; n < 101; n++) revocations.add([n], 200);
    // All expire at the same time; only as many as there may be are kept.
    const known = (revocations as unknown as { expiries: Map<string, number> }).expiries;
    for (let n = 0; known.size < 10_000; n++) known.set(String(n), 200);
    expect(revocations.has([0])).toBe(true);
    revocations.add(['new'], 200);
    expect([[0], [1], ['new']].map((token) => revocations.has(token))).toEqual([false, true, true]);
    expect(known.size).toBe(10_000);
  });
});
