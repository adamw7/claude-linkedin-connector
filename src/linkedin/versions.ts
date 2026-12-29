/**
 * Newest LinkedIn API version (YYYYMM) verified when this release was cut.
 * LinkedIn supports each monthly version for about a year, after which it
 * answers `426 NONEXISTENT_VERSION`; {@link ApiVersion.recover} handles that.
 */
export const DEFAULT_API_VERSION = '202609';

export function isValidApiVersion(version: string): boolean {
  return /^\d{6}(\.\d{2})?$/.test(version);
}

/** The months from year 0 to a version's, so that versions can be told apart by how far they are from each other. */
const monthOf = (version: string): number => Number(version.slice(0, 4)) * 12 + Number(version.slice(4, 6)) - 1;
const currentMonth = (now: Date): number => now.getUTCFullYear() * 12 + now.getUTCMonth();

/** How many months ago a version came out. */
export const apiVersionAge = (version: string, now: Date): number => currentMonth(now) - monthOf(version);

/** Monthly versions from `now`'s month backwards, newest first. */
export function recentApiVersions(now: Date, count = 13): string[] {
  return Array.from({ length: count }, (_, i) => {
    const m = currentMonth(now) - i;
    return `${Math.floor(m / 12)}${String((m % 12) + 1).padStart(2, '0')}`;
  });
}

/** The LinkedIn-Version header value, shared by every client in the process. */
export class ApiVersion {
  constructor(
    private current: string = DEFAULT_API_VERSION,
    private readonly now: () => Date = () => new Date(),
    private readonly log: (message: string) => void = () => {},
  ) {}

  get value(): string {
    return this.current;
  }

  /**
   * LinkedIn rejects both sunset and not-yet-released versions with 426, so
   * look for the live version closest to the rejected one, which the connector
   * was tested with: the further apart two are, the more LinkedIn has changed
   * between them. Of two as close, the newer one, which lasts longer.
   * `attempt` re-sends the rejected request (which LinkedIn did not process)
   * with a candidate version. Returns the first non-426 response, or undefined
   * when every candidate was rejected.
   */
  async recover(failed: string, attempt: (version: string) => Promise<Response>): Promise<Response | undefined> {
    const distance = (version: string) => Math.abs(monthOf(version) - monthOf(failed));
    // Newest first, which sorting keeps for those as close.
    for (const candidate of recentApiVersions(this.now()).sort((a, b) => distance(a) - distance(b))) {
      if (candidate === failed) continue;
      const response = await attempt(candidate);
      if (response.status === 426) {
        await response.body?.cancel();
        continue;
      }
      if (this.current === failed) {
        this.log(`LinkedIn API version ${failed} is not active; switched to ${candidate}.`);
        this.current = candidate;
      }
      return response;
    }
    return undefined;
  }
}
