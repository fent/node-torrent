import { expect } from 'chai';
import Queue from '../src/queue';

describe('Queue', () => {
  it('Processes tasks with numeric concurrency', async () => {
    const results: number[] = [];
    let maxRunning = 0;

    const q = new Queue<number, number>(async (task) => {
      maxRunning = Math.max(maxRunning, q.running());
      await new Promise((resolve) => setTimeout(resolve, 10));
      results.push(task);
      return task * 2;
    }, 2);

    expect(q.concurrency).to.equal(2);
    expect(q.length()).to.equal(0);
    expect(q.running()).to.equal(0);
    await q.drain();

    const promises = [q.push(1), q.push(2), q.push(3)];
    expect(q.running()).to.equal(2);
    expect(q.length()).to.equal(1);

    const drainPromise = q.drain();
    const values = await Promise.all(promises);
    await drainPromise;

    expect(maxRunning).to.equal(2);
    expect(results).to.deep.equal([1, 2, 3]);
    expect(values).to.deep.equal([2, 4, 6]);
    expect(q.length()).to.equal(0);
    expect(q.running()).to.equal(0);
  });

  it('Rejects push promise when worker throws', async () => {
    const q = new Queue<number, number>(async (task) => {
      if (task < 0) throw new Error('negative');
      return task;
    }, 1);

    let caught: Error | null = null;
    try {
      await q.push(-1);
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).to.be.an('error');
    expect(caught?.message).to.equal('negative');
    expect(await q.push(5)).to.equal(5);
  });

  it('Allows updating concurrency dynamically', async () => {
    const started: number[] = [];
    const resolvers: Array<() => void> = [];

    const q = new Queue<number>(async (task) => {
      started.push(task);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    }, 1);

    const p1 = q.push(1);
    const p2 = q.push(2);
    expect(q.running()).to.equal(1);
    expect(q.length()).to.equal(1);

    q.concurrency = 2;
    expect(q.concurrency).to.equal(2);
    expect(q.running()).to.equal(2);
    expect(q.length()).to.equal(0);

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(started).to.deep.equal([1, 2]);
    for (const resolve of resolvers) resolve();
    await Promise.all([p1, p2]);
  });
});
