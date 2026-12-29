import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Locks } from '../src/lock.js';
import { redact } from '../src/log.js';
import { setup } from './helpers.js';

const MINUTE = 60_000;

/** A clock that only moves when somebody sleeps. */
function clock() {
  const c = { time: Date.parse('2026-12-01T00:00:00.000Z'), now: () => c.time, sleep: async (ms: number) => void (c.time += ms) };
  return c;
}

test('lock: the daily job and the backfill run together, but unpin waits for both', async () => {
  const { state } = setup();
  const c = clock();
  const daily = await Locks.acquire(state, ['incremental'], c);
  const backfill = await Locks.acquire(state, ['backfill'], c);
  const all = ['backfill', 'incremental', 'unpin'];
  await assert.rejects(Locks.acquire(state, all, { ...c, waitMs: MINUTE }), /holds the lock "backfill"/);
  await backfill.release();
  await assert.rejects(Locks.acquire(state, all, { ...c, waitMs: MINUTE }), /holds the lock "incremental"/);
  await daily.release();
  const unpin = await Locks.acquire(state, all, { ...c, waitMs: 0 });
  await assert.rejects(Locks.acquire(state, ['incremental'], { ...c, waitMs: 0 }));
  await unpin.release();
});

test('lock: a killed run holds its lock for 10 minutes, so a retry waits and then runs', async () => {
  const { state } = setup();
  const c = clock();
  await Locks.acquire(state, ['incremental'], c);
  const start = c.time;
  await (await Locks.acquire(state, ['incremental'], c)).release();
  assert.ok(c.time - start >= 10 * MINUTE && c.time - start < 11 * MINUTE);
});

test('lock: a live run renews its lock, and stops when another run has it', async () => {
  const { state } = setup();
  const c = clock();
  const lost: string[] = [];
  const locks = await Locks.acquire(state, ['backfill'], { ...c, onLost: (name) => lost.push(name) });
  for (let i = 0; i < 20; i++) {
    c.time += 2 * MINUTE;
    await locks.renew();
  }
  await assert.rejects(Locks.acquire(state, ['backfill'], { ...c, waitMs: 0 }));
  assert.deepEqual(lost, []);

  c.time += 11 * MINUTE; // the run hangs, and another one takes the lock
  const other = await Locks.acquire(state, ['backfill'], { ...c, waitMs: 0 });
  await locks.renew();
  assert.deepEqual(lost, ['backfill']);
  await locks.release();
  // The old run does not free the new lock.
  await assert.rejects(Locks.acquire(state, ['backfill'], { ...c, waitMs: 0 }));
  await other.release();
});

test('lock: locks that a run holds do not end while it waits for the next one', async () => {
  const { state } = setup();
  const c = clock();
  const start = c.time;
  const daily = await Locks.acquire(state, ['incremental'], c);
  let stolen = false;
  const unpin = await Locks.acquire(state, ['backfill', 'incremental', 'unpin'], {
    ...c,
    // The daily job runs for 12 minutes. A backfill tries to start all the time.
    sleep: async (ms) => {
      await c.sleep(ms);
      await daily.renew();
      await Locks.acquire(state, ['backfill'], { ...c, waitMs: 0 }).then(
        () => (stolen = true),
        () => {},
      );
      if (c.time - start >= 12 * MINUTE) await daily.release();
    },
  });
  assert.equal(stolen, false);
  await unpin.release();
});

test('lock: a run that hangs notices that another run had the lock and finished', async () => {
  const { state } = setup();
  const c = clock();
  const lost: string[] = [];
  const locks = await Locks.acquire(state, ['backfill'], { ...c, onLost: (name) => lost.push(name) });
  c.time += 11 * MINUTE;
  await (await Locks.acquire(state, ['backfill'], { ...c, waitMs: 0 })).release();
  await locks.renew();
  assert.deepEqual(lost, ['backfill']);
});

test('lock: two renewals at the same time do not lose the lock', async () => {
  const { state } = setup();
  const lost: string[] = [];
  // Like GCS: a read asks for the version and then for its content. A write
  // between the two deletes the old version, so the read finds nothing.
  let generation = 0;
  let document: { value: unknown; version: string } | undefined;
  const slow = () => new Promise((resolve) => setImmediate(resolve));
  state.readVersion = async <T>() => {
    const version = document?.version;
    await slow();
    return (document?.version === version ? document : undefined) as { value: T; version: string } | undefined;
  };
  state.writeIf = async (_key, value, version) => {
    await slow();
    if ((document?.version ?? null) !== version) return false;
    document = { value, version: String(++generation) };
    return true;
  };
  const locks = await Locks.acquire(state, ['backfill'], { onLost: (name) => lost.push(name) });
  const before = generation;
  const first = locks.renew();
  await slow(); // the first one is now between its read and its write
  await Promise.all([first, locks.renew()]);
  assert.equal(generation, before + 1);
  assert.deepEqual(lost, []);
  await locks.release();
});

test('lock: a run that cannot reach the state store stops before its lock ends', async () => {
  const { state } = setup();
  const c = clock();
  const lost: string[] = [];
  const start = c.time;
  const locks = await Locks.acquire(state, ['backfill'], { ...c, onLost: (name) => lost.push(name) });
  state.readVersion = async () => {
    throw new Error('no network');
  };
  while (lost.length === 0) {
    c.time += 2 * MINUTE;
    await locks.renew();
  }
  assert.ok(c.time - start < 10 * MINUTE);
});

test('log: the values of the secret settings do not reach the logs', () => {
  const before = { ...process.env };
  process.env.RPC_URL = 'https://rpc.test/v1/FAKEAPIKEY123/';
  process.env.PGPASSWORD = 'pa"ss';
  try {
    const text = redact(JSON.stringify({ m: 'URL: https://rpc.test/v1/FAKEAPIKEY123 path /v1/FAKEAPIKEY123/ pw pa"ss' }));
    assert.ok(!text.includes('FAKEAPIKEY123'), text);
    assert.ok(!text.includes('pa\\"ss'), text);
    JSON.parse(text);
  } finally {
    process.env = before;
  }
});
