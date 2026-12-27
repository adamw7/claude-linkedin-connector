import { describe, expect, it } from 'vitest';
import { UserInputError } from '../src/errors.js';
import { MediaBudget } from '../src/mcp/media-budget.js';

const never = new AbortController().signal;
/** Whether `promise` has settled once everything that can happen now has. */
const settled = async (promise: Promise<unknown>) => {
  let done = false;
  void promise.then(() => (done = true), () => (done = true));
  await new Promise((resolve) => setImmediate(resolve));
  return done;
};

describe('MediaBudget', () => {
  it('lets calls hold media together while they fit, and has the others wait for their turn', async () => {
    const budget = new MediaBudget(100);
    const first = await budget.reserve(60, never);
    const second = await budget.reserve(40, never);
    const third = budget.reserve(30, never);
    const fourth = budget.reserve(20, never);
    expect(await settled(third)).toBe(false);
    second.release();
    await third;
    // Only 10 are left.
    expect(await settled(fourth)).toBe(false);
    first.release();
    await fourth;
  });

  it('gives back what the media turn out not to need, once', async () => {
    const budget = new MediaBudget(100);
    const first = await budget.reserve(100, never);
    const second = budget.reserve(70, never);
    // 11 bytes and two copies of them take 33; 10 take 30.
    first.hold([Buffer.alloc(4), Buffer.alloc(7)], 2);
    expect(await settled(second)).toBe(false);
    first.hold([Buffer.alloc(4), Buffer.alloc(6)], 2);
    await second;
    // They can't grow again, and releasing them twice frees nothing more.
    first.hold([Buffer.alloc(90)], 0);
    first.release();
    first.release();
    const third = budget.reserve(31, never);
    expect(await settled(third)).toBe(false);
    (await second).release();
    await third;
  });

  it('frees the memory of files at once when the call ends, but not what they share with others', async () => {
    const [file, slice] = [Buffer.allocUnsafeSlow(10_000), Buffer.allocUnsafeSlow(10_000).subarray(0, 10)];
    const reservation = await new MediaBudget(100).reserve(50, never);
    reservation.hold([file, file, slice], 0);
    expect(file.length).toBe(10_000);
    reservation.release();
    expect([file.length, file.buffer.byteLength]).toEqual([0, 0]);
    expect([slice.length, slice.buffer.byteLength]).toEqual([10, 10_000]);
  });

  it('takes one that is larger than all of it, alone', async () => {
    const budget = new MediaBudget(100);
    const large = await budget.reserve(1000, never);
    const small = budget.reserve(1, never);
    expect(await settled(small)).toBe(false);
    large.release();
    await small;
  });

  it('keeps a large one from waiting for ever behind small ones', async () => {
    const budget = new MediaBudget(100);
    const first = await budget.reserve(50, never);
    const large = budget.reserve(100, never);
    const small = budget.reserve(10, never);
    expect(await settled(small)).toBe(false);
    first.release();
    await large;
    expect(await settled(small)).toBe(false);
  });

  it('says it is busy after waiting too long, and lets those behind go ahead', async () => {
    const budget = new MediaBudget(100, 20);
    const first = await budget.reserve(50, never);
    const large = budget.reserve(100, never);
    const small = budget.reserve(10, new AbortController().signal);
    await expect(large).rejects.toThrow(
      new UserInputError('The connector is busy with other images, documents and videos. Nothing was published: try again in a minute.'),
    );
    await small;
    first.release();
    await budget.reserve(90, never);
  });

  it('stops waiting when the call is cancelled, and takes nothing', async () => {
    const budget = new MediaBudget(100);
    const reason = new Error('Cancelled');
    const cancelled = new AbortController();
    const first = await budget.reserve(100, never);
    const waiting = budget.reserve(10, cancelled.signal);
    cancelled.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    await expect(budget.reserve(10, cancelled.signal)).rejects.toBe(reason);
    first.release();
    // Also when it would fit.
    await expect(budget.reserve(10, cancelled.signal)).rejects.toBe(reason);
    await budget.reserve(100, never);
  });

  it('gives back the memory of a call that is cancelled just as its turn comes', async () => {
    const budget = new MediaBudget(100);
    const reason = new Error('Cancelled');
    const cancelled = new AbortController();
    const first = await budget.reserve(100, never);
    const second = budget.reserve(100, cancelled.signal);
    const third = budget.reserve(100, never);
    // At once, as when the connections of both calls close together.
    first.release();
    cancelled.abort(reason);
    await expect(second).rejects.toBe(reason);
    await third;
  });
});
