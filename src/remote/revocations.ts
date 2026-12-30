import { createHash } from 'node:crypto';

/** Far more than people use one server; the oldest are forgotten beyond this. */
const MAX_REVOKED = 10_000;

/**
 * Access tokens that no longer count although they haven't expired. As the server has no database, only this process
 * knows them, until it restarts: a token that LinkedIn refuses is soon found out again. Hashed, so it holds no tokens.
 */
export class Revocations {
  /** When each token expires, in seconds, after which it needn't be known; oldest first. */
  private readonly expiries = new Map<string, number>();

  constructor(private readonly nowSeconds: () => number) {}

  /** `token` is what tells a token from others, rather than its text, which can be written in more than one way. */
  add(token: readonly unknown[], expiresAt: number): void {
    const now = this.nowSeconds();
    for (const [known, expiry] of this.expiries) if (expiry < now) this.expiries.delete(known);
    this.expiries.set(this.idOf(token), expiresAt);
    if (this.expiries.size > MAX_REVOKED) this.expiries.delete(this.expiries.keys().next().value!);
  }

  has(token: readonly unknown[]): boolean {
    return this.hasId(this.idOf(token));
  }

  /** Like {@link has}, by what {@link idOf} gave for the token. */
  hasId(id: string): boolean {
    return this.expiries.has(id);
  }

  /** Stands for a token, in 43 characters that say nothing about it. */
  idOf(token: readonly unknown[]): string {
    return createHash('sha256').update(JSON.stringify(token)).digest('base64url');
  }
}
