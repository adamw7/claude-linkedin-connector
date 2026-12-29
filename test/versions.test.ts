import { describe, expect, it } from 'vitest';
import { ApiVersion, apiVersionAge, DEFAULT_API_VERSION, isValidApiVersion, recentApiVersions } from '../src/linkedin/versions.js';

const rejected = () => new Response('{"code":"NONEXISTENT_VERSION"}', { status: 426 });
const accepted = () => new Response('{}', { status: 200 });

describe('LinkedIn API versions', () => {
  it('validates version strings', () => {
    expect(isValidApiVersion(DEFAULT_API_VERSION)).toBe(true);
    expect(isValidApiVersion('202401.01')).toBe(true);
    expect(isValidApiVersion('2024-01')).toBe(false);
    expect(isValidApiVersion('20240101')).toBe(false);
  });

  it('lists recent months newest first, across a year boundary', () => {
    expect(recentApiVersions(new Date('2026-02-10T00:00:00Z'), 4)).toEqual(['202602', '202601', '202512', '202511']);
  });

  it('tells how many months ago a version came out', () => {
    expect(apiVersionAge('202609', new Date('2026-09-30T23:59:59Z'))).toBe(0);
    expect(apiVersionAge('202609', new Date('2027-06-01T00:00:00Z'))).toBe(9);
    expect(apiVersionAge('202609.01', new Date('2027-06-01T00:00:00Z'))).toBe(9);
    expect(apiVersionAge('202611', new Date('2026-10-01T00:00:00Z'))).toBe(-1);
  });

  /** The versions tried, in order, when LinkedIn rejects `failed` in October 2026 and accepts only `live`. */
  async function triedUntil(live: string, failed: string): Promise<string[]> {
    const version = new ApiVersion(failed, () => new Date('2026-10-17T00:00:00Z'));
    const tried: string[] = [];
    const response = await version.recover(failed, async (candidate) => {
      tried.push(candidate);
      return candidate === live ? accepted() : rejected();
    });
    expect(response?.status).toBe(200);
    expect(version.value).toBe(live);
    return tried;
  }

  it('switches from a version LinkedIn has retired to the oldest live one, which has changed the least since', async () => {
    expect(await triedUntil('202512', '202409')).toEqual(['202510', '202511', '202512']);
    expect(await triedUntil('202512', '202409.02')).toEqual(['202510', '202511', '202512']);
  });

  it('switches from a version LinkedIn does not have yet to the newest live one', async () => {
    expect(await triedUntil('202609', '202701')).toEqual(['202610', '202609']);
  });

  it('switches from a version in between to the closest live one, the newer of two as close', async () => {
    expect(await triedUntil('202604', '202606')).toEqual(['202607', '202605', '202608', '202604']);
  });

  it('says in the log which version it switched to', async () => {
    const logs: string[] = [];
    const version = new ApiVersion('202409', () => new Date('2026-10-17T00:00:00Z'), (m) => logs.push(m));
    await version.recover('202409', async (candidate) => (candidate === '202511' ? accepted() : rejected()));
    expect(logs).toEqual(['LinkedIn API version 202409 is not active; switched to 202511.']);
  });

  it('switches once when several requests sent with the rejected version recover', async () => {
    const logs: string[] = [];
    const version = new ApiVersion('202409', () => new Date('2026-10-17T00:00:00Z'), (m) => logs.push(m));
    const live = async (candidate: string) => (candidate === '202610' ? accepted() : rejected());
    await version.recover('202409', live);
    // A second request, sent before the first recovered, comes back rejected too.
    expect((await version.recover('202409', live))?.status).toBe(200);
    expect(version.value).toBe('202610');
    expect(logs).toEqual(['LinkedIn API version 202409 is not active; switched to 202610.']);
  });

  it('gives up when no recent version is accepted', async () => {
    const version = new ApiVersion('202609', () => new Date('2026-10-17T00:00:00Z'));
    const tried: string[] = [];
    expect(
      await version.recover('202609', async (candidate) => {
        tried.push(candidate);
        return rejected();
      }),
    ).toBeUndefined();
    expect(version.value).toBe('202609');
    // The 13 months back from now, but not the version LinkedIn just rejected.
    expect(tried).toEqual(['202610', '202608', '202607', '202606', '202605', '202604', '202603', '202602', '202601', '202512', '202511', '202510']);
  });
});
