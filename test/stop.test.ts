// Stops a run at every single change that it makes (each state write, each
// copy at a provider, each removal), one after the other. After each stop a
// new run starts, and then nothing may be lost, paid twice or left behind.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { listPending } from '../src/journal.js';
import { isLive, listManifests, readEntries } from '../src/manifest.js';
import { pin } from '../src/pin.js';
import type { TableName } from '../src/source.js';
import type { StateStore } from '../src/state.js';
import { buildFile } from '../src/unixfs.js';
import { unpin } from '../src/unpin.js';
import type { Uploader } from '../src/uploader.js';
import { config, pinnedMetadata as metadata, reachable, setup, sha256, uuid } from './helpers.js';

type World = ReturnType<typeof setup>;
const METADATA: TableName = 'compiled_contracts_metadata';
const incremental = config({ mode: 'incremental', incrementalStart: '2026-01-01T00:00:00.000Z' });

/** The same world, but every change after the given number of changes fails, as if the process was killed. */
function stopAfter(t: World, changes: number) {
  const status = { stopped: false };
  let left = changes;
  const change = () => {
    if (left-- > 0) return;
    status.stopped = true;
    throw new Error('stopped');
  };
  const guard = <T extends object>(target: T, names: string[]): T =>
    new Proxy(target, {
      get(object, name) {
        const value = Reflect.get(object, name);
        if (typeof value !== 'function') return value;
        if (!names.includes(String(name))) return value.bind(object);
        return async (...args: unknown[]) => {
          change();
          return value.apply(object, args);
        };
      },
    });
  // The two providers are two changes, so a stop between them is tested too.
  const uploader: Uploader = guard<Uploader>(t.uploader, ['removePiece']);
  const upload: Uploader['upload'] = async (car, name, pieceCid) => {
    for (const provider of ['1', '2']) {
      if ((await t.uploader.pieces(provider)).includes(pieceCid)) continue;
      change();
      t.uploader.down = new Set(['1', '2'].filter((id) => id !== provider));
      await t.uploader.upload(car, name, pieceCid).catch(() => {});
      t.uploader.down.clear();
    }
    return (await t.uploader.findCopies(pieceCid)).copies;
  };
  const state = guard<StateStore>(t.state, ['write', 'writeBytes', 'remove', 'move']);
  return {
    status,
    deps: {
      ...t,
      state,
      uploader: new Proxy(uploader, { get: (o, n) => (n === 'upload' ? upload : Reflect.get(o, n)) }),
    },
  };
}

/** What must be true when all runs are finished. */
async function check(t: World, context: string) {
  assert.deepEqual(await listPending(t.state), [], `${context}: no unfinished upload`);
  const live = (await listManifests(t.state)).filter(isLive);
  const wanted = [...new Set(live.map((m) => m.pieceCid))].sort();
  for (const provider of ['1', '2']) {
    assert.deepEqual(await t.uploader.pieces(provider), wanted, `${context}: each piece has a live manifest, and each manifest its piece`);
  }

  const listed = new Set<string>();
  for (const manifest of live) {
    for (const e of await readEntries(t.state, manifest.name)) listed.add(`${e.table}/${e.key}`);
  }
  assert.deepEqual([...listed].sort(), t.source.rows.map((r) => `${r.table}/${r.key}`).sort(), `${context}: exactly the existing rows are listed`);

  const files = new Set<string>();
  for (const piece of wanted) for (const cid of reachable(join(t.dir, 'providers', 'provider-1', `${piece}.car`))) files.add(cid);
  for (const row of t.source.rows) {
    assert.ok(files.has(buildFile(row.content).cid.toString('hex')), `${context}: the file of ${row.key} is stored`);
  }
  return files;
}

/** Runs a scenario with a stop after 0, 1, 2, ... changes, until the run finishes without a stop. */
async function everyStop(
  scenario: (stop: number) => Promise<{ t: World; run: (deps: World) => Promise<unknown>; after: () => Promise<void> }>,
) {
  let stops = 0;
  for (; ; stops++) {
    const { t, run, after } = await scenario(stops);
    const { deps, status } = stopAfter(t, stops);
    await run(deps as unknown as World).catch((error) => {
      if (!status.stopped) throw error;
    });
    await after();
    if (!status.stopped) break;
  }
  return stops;
}

function newRows(t: World) {
  t.source.add('sources', sha256('A'), 'A', '2026-02-01T00:00:00.000Z');
  t.source.add('sources', sha256('B'), 'B', '2026-02-01T00:00:01.000Z');
  t.source.add(METADATA, uuid(1), metadata('one'), '2026-02-01T00:00:02.000Z');
}

test('daily run: a stop at any point, then new rows arrive, then the next run', async () => {
  const stops = await everyStop(async (stop) => {
    const t = setup();
    newRows(t);
    return {
      t,
      run: (deps) => pin({ ...deps, config: incremental }),
      after: async () => {
        t.source.add('sources', sha256('C'), 'C', '2026-02-02T00:00:00.000Z');
        await pin({ ...t, config: incremental });
        await check(t, `stop ${stop}`);
      },
    };
  });
  assert.ok(stops >= 8, `the run has ${stops} changes`);
});

test('daily run: a stop at any point, then a row is deleted, then unpin runs first', async () => {
  await everyStop(async (stop) => {
    const t = setup();
    newRows(t);
    return {
      t,
      run: (deps) => pin({ ...deps, config: incremental }),
      after: async () => {
        t.source.remove('sources', sha256('A'));
        // allowMissing: when the stop was before the upload, no CAR file had the row.
        await t.state.write('unpin/requests/a.json', { table: 'sources', keys: [sha256('A')], allowMissing: true });
        // When the rows of a stopped upload changed, its piece is removed again
        // after one hour, and the request stays open until then.
        await unpin(t).catch((error) => assert.match(String(error), /one hour later/));
        await unpin({ ...t, now: () => new Date(Date.now() + 2 * 3_600_000) });
        await pin({ ...t, config: incremental });
        const files = await check(t, `stop ${stop}`);
        assert.ok(!files.has(buildFile(Buffer.from('A')).cid.toString('hex')), `stop ${stop}: the deleted file is gone`);
        assert.deepEqual(await t.state.list('unpin/requests/'), []);
      },
    };
  });
});

test('backfill in several CAR files: a stop at any point, then a row appears between the others', async () => {
  const settings = config({ mode: 'backfill', carMaxFiles: 2 });
  await everyStop(async (stop) => {
    const t = setup();
    for (let i = 10; i < 16; i++) t.source.add(METADATA, uuid(i), metadata(`m${i}`), '2026-01-01T00:00:00.000Z');
    return {
      t,
      run: (deps) => pin({ ...deps, config: settings }),
      after: async () => {
        t.source.add(METADATA, uuid(99), metadata('late'), '2026-01-01T00:00:00.000Z');
        // The backfill can be past the new row: then it is a row for the daily job.
        await pin({ ...t, config: settings });
        await pin({ ...t, config: incremental });
        await t.state.write('pin/requests/late.json', { table: METADATA, keys: [uuid(99)] });
        await pin({ ...t, config: incremental });
        await check(t, `stop ${stop}`);
      },
    };
  });
});

test('unpin with two CAR files: a stop at any point, then unpin again', async () => {
  const stops = await everyStop(async (stop) => {
    const t = setup();
    for (let i = 1; i <= 6; i++) t.source.add(METADATA, uuid(i), metadata(`m${i}`), '2026-01-01T00:00:00.000Z');
    await pin({ ...t, config: config({ mode: 'backfill', batchRows: 3, carMaxFiles: 3 }) });
    for (const i of [1, 4]) t.source.remove(METADATA, uuid(i));
    await t.state.write('unpin/requests/x.json', { table: METADATA, keys: [uuid(1), uuid(4)] });
    return {
      t,
      run: (deps) => unpin(deps),
      after: async () => {
        await unpin(t);
        const files = await check(t, `stop ${stop}`);
        for (const i of [1, 4]) {
          assert.ok(!files.has(buildFile(Buffer.from(metadata(`m${i}`))).cid.toString('hex')), `stop ${stop}: file ${i} is gone`);
        }
        const done = await t.state.read<{ removed: string[] }>('unpin/done/x.json');
        assert.deepEqual(done?.removed, [uuid(1), uuid(4)]);
        assert.deepEqual(await t.state.list('unpin/requests/'), []);
      },
    };
  });
  assert.ok(stops >= 16, `the run has ${stops} changes`);
});

test('unpin of one of two rows with the same text: a stop at any point never removes the file', async () => {
  await everyStop(async (stop) => {
    const t = setup();
    for (const i of [1, 2]) t.source.add(METADATA, uuid(i), metadata('same'), '2026-01-01T00:00:00.000Z');
    t.source.add('sources', sha256('S'), 'S', '2026-01-01T00:00:00.000Z');
    await pin({ ...t, config: config() });
    t.source.remove(METADATA, uuid(2));
    await t.state.write('unpin/requests/x.json', { table: METADATA, keys: [uuid(2)] });
    return {
      t,
      run: (deps) => unpin(deps),
      after: async () => {
        for (const provider of ['1', '2']) assert.equal((await t.uploader.pieces(provider)).length, 1, `stop ${stop}`);
        await unpin(t);
        await check(t, `stop ${stop}`);
      },
    };
  });
});

test('a long pin request in several CAR files: a stop at any point, then the next run', async () => {
  await everyStop(async (stop) => {
    const t = setup();
    const keys = [];
    for (let i = 0; i < 6; i++) {
      t.source.add(METADATA, uuid(i), metadata(`m${i}`), '2025-01-01T00:00:00.000Z');
      keys.push(uuid(i));
    }
    await t.state.write('pin/requests/r.json', { table: METADATA, keys });
    const settings = { ...incremental, carMaxFiles: 2 };
    return {
      t,
      run: (deps) => pin({ ...deps, config: settings }),
      after: async () => {
        await pin({ ...t, config: settings });
        await check(t, `stop ${stop}`);
        const live = (await listManifests(t.state)).filter(isLive);
        assert.deepEqual(live.map((m) => m.rows), [2, 2, 2], `stop ${stop}: no row is stored twice`);
        assert.deepEqual(await t.state.list('pin/requests/'), []);
      },
    };
  });
});
