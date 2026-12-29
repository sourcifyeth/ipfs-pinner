import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { listManifests, readEntries } from '../src/manifest.js';
import { type Cursor, RateLimiter, cursorKey, pin } from '../src/pin.js';
import { buildFile, cidToString } from '../src/unixfs.js';
import { PINNED_METADATA, addFixtureRows, config, pinnedMetadata, reachable, setup, sha256 } from './helpers.js';

/** Every row that must be pinned, as "table/key" -> CID. */
function expectedCids(source: ReturnType<typeof setup>['source']): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of source.rows) {
    if (row.table === 'compiled_contracts_metadata' && !PINNED_METADATA.includes(row.key)) continue;
    out.set(`${row.table}/${row.key}`, cidToString(buildFile(row.content).cid));
  }
  return out;
}

test('backfill: one CAR file at two providers with every pinned row, and the skip counts', async () => {
  const t = setup();
  addFixtureRows(t.source);
  const result = await pin({ ...t, config: config({ mode: 'backfill' }) });

  assert.equal(result.cars.length, 1);
  const [manifest] = await listManifests(t.state);
  assert.deepEqual(manifest.copies.map((c) => c.providerId), ['1', '2']);
  assert.deepEqual(manifest.counts, {
    sources: 3,
    compiled_contracts_metadata: 2,
    'skipped:swarm': 2,
    'skipped:no-ipfs-hash': 1,
    'skipped:no-cbor': 1,
  });

  // The manifest lists each pinned row with its CID, and nothing else.
  const entries = await readEntries(t.state, manifest.name);
  const listed = new Map(entries.map((e) => [`${e.table}/${e.key}`, e.cid]));
  assert.deepEqual(listed, expectedCids(t.source));

  // Each provider has the CAR file, and every CID can be reached from its root.
  for (const provider of ['1', '2']) {
    const path = join(t.dir, 'providers', `provider-${provider}`, `${manifest.pieceCid}.car`);
    const cids = [...reachable(path)].map((hex) => cidToString(Buffer.from(hex, 'hex')));
    for (const cid of listed.values()) assert.ok(cids.includes(cid), `${cid} is in the CAR file`);
    assert.ok(cids.includes(manifest.root));
  }

  // The metadata of 0x79b3…0E91 has the CID that is in its on-chain bytecode.
  assert.equal(
    listed.get(`compiled_contracts_metadata/${PINNED_METADATA[0]}`),
    cidToString(Buffer.from('1220c014ed4399f7da6bd0baf80ba3b648c07daa309b18818b8cdaada0da8c2d8435', 'hex')),
  );
});

test('backfill: a second run uploads nothing', async () => {
  const t = setup();
  addFixtureRows(t.source);
  await pin({ ...t, config: config({ mode: 'backfill' }) });
  const second = await pin({ ...t, config: config({ mode: 'backfill' }) });
  assert.equal(second.cars.length, 0);
  assert.equal(second.rows, 0);
  assert.equal(t.uploader.stored, 2);
  const cursor = await t.state.read<Cursor>(cursorKey('backfill'));
  assert.deepEqual(cursor?.done, { sources: true, compiled_contracts_metadata: true });
});

test('backfill: CAR_MAX_FILES splits the rows, and each row is in exactly one CAR file', async () => {
  const t = setup();
  addFixtureRows(t.source);
  const result = await pin({ ...t, config: config({ mode: 'backfill', carMaxFiles: 2 }) });
  assert.ok(result.cars.length >= 2);
  const seen: string[] = [];
  for (const manifest of await listManifests(t.state)) {
    for (const entry of await readEntries(t.state, manifest.name)) seen.push(`${entry.table}/${entry.key}`);
  }
  assert.deepEqual(seen.sort(), [...expectedCids(t.source).keys()].sort());
});

test('a failed upload does not move the cursor, and the next run uploads the same rows', async () => {
  const t = setup();
  addFixtureRows(t.source);
  t.uploader.down = new Set(['1', '2']);
  await assert.rejects(pin({ ...t, config: config({ mode: 'backfill' }) }));
  assert.equal(await t.state.read(cursorKey('backfill')), undefined);
  assert.equal((await listManifests(t.state)).length, 0);

  t.uploader.down.clear();
  const result = await pin({ ...t, config: config({ mode: 'backfill' }) });
  assert.equal(result.cars.length, 1);
  const entries = await readEntries(t.state, result.cars[0]);
  assert.equal(entries.length, expectedCids(t.source).size);
});

test('incremental: the first run only sets the cursor to now minus the lag', async () => {
  const t = setup();
  addFixtureRows(t.source, '2026-11-30T23:00:00.000Z');
  const result = await pin({ ...t, config: config({ mode: 'incremental' }) });
  assert.equal(result.cars.length, 0);
  const cursor = await t.state.read<Cursor>(cursorKey('incremental'));
  assert.equal(cursor?.positions.sources, '2026-11-30T23:45:00.000Z');
});

test('incremental: new rows go into one CAR file; rows younger than the lag wait', async () => {
  const t = setup();
  const settings = config({ mode: 'incremental', batchRows: 3 });
  await pin({ ...t, config: settings });

  addFixtureRows(t.source, '2026-11-30T23:50:00.000Z');
  t.source.now = new Date('2026-12-01T00:05:00.000Z');
  const sol = 'contract Young {}';
  t.source.add('sources', 'young', sol, '2026-11-30T23:55:00.000Z');

  const result = await pin({ ...t, config: settings });
  assert.equal(result.cars.length, 1);
  const keys = (await readEntries(t.state, result.cars[0])).map((e) => e.key);
  assert.ok(!keys.includes('young'), 'the row from 23:55 waits, because the lag ends at 23:50');
  assert.equal(keys.length, 5);

  // Nothing new: no CAR file. Then the young row is older than the lag.
  assert.equal((await pin({ ...t, config: settings })).cars.length, 0);
  t.source.now = new Date('2026-12-01T00:20:00.000Z');
  const later = await pin({ ...t, config: settings });
  assert.equal(later.cars.length, 1);
  assert.deepEqual((await readEntries(t.state, later.cars[0])).map((e) => e.key), ['young']);
});

test('incremental: rows with an equal created_at are not lost at a batch limit', async () => {
  const t = setup();
  const settings = config({ mode: 'incremental', batchRows: 2, incrementalStart: '2026-01-01T00:00:00.000Z' });
  for (let i = 0; i < 7; i++) t.source.add('sources', `k${i}`, `content ${i}`, '2026-02-01T00:00:00.000Z');
  const result = await pin({ ...t, config: settings });
  const keys = (await readEntries(t.state, result.cars[0])).map((e) => e.key);
  assert.equal(keys.length, 7);
});

test('only skipped rows: no CAR file, but the cursor moves past them', async () => {
  const t = setup();
  const settings = config({ mode: 'incremental', incrementalStart: '2026-01-01T00:00:00.000Z' });
  t.source.add('compiled_contracts_metadata', 'a', '{"language":"Vyper","compiler":{"version":"0.3.10"}}', '2026-02-01T00:00:00.000Z');
  const result = await pin({ ...t, config: settings });
  assert.equal(result.cars.length, 0);
  assert.equal(result.counts['skipped:not-solidity'], 1);
  const cursor = await t.state.read<Cursor>(cursorKey('incremental'));
  assert.equal(cursor?.positions.compiled_contracts_metadata, '2026-02-01T00:00:00.000Z');
});

test('incremental: a pin request pins rows that changed without a new created_at', async () => {
  const t = setup();
  const settings = config({ mode: 'incremental', incrementalStart: '2026-01-01T00:00:00.000Z' });
  t.source.add('sources', sha256('old'), 'old', '2025-01-01T00:00:00.000Z');
  await t.state.write('pin/requests/repaired.json', { table: 'sources', keys: [sha256('old')] });
  const result = await pin({ ...t, config: settings });
  assert.deepEqual((await readEntries(t.state, result.cars[0])).map((e) => e.key), [sha256('old')]);
  assert.deepEqual(await t.state.list('pin/requests/'), []);
  assert.deepEqual(await t.state.list('pin/done/'), ['pin/done/repaired.json']);
});

test('one provider is down for days: its piece is finished later, and new rows do not make a second piece', async () => {
  const t = setup();
  const settings = config({ mode: 'incremental', incrementalStart: '2026-01-01T00:00:00.000Z' });
  t.source.add('sources', sha256('A'), 'A', '2026-02-01T00:00:00.000Z');
  t.uploader.down = new Set(['2']);
  await assert.rejects(pin({ ...t, config: settings }));
  t.source.add('sources', sha256('B'), 'B', '2026-02-02T00:00:00.000Z');
  await assert.rejects(pin({ ...t, config: settings }));
  assert.equal((await t.uploader.pieces('1')).length, 1);

  t.uploader.down.clear();
  const result = await pin({ ...t, config: settings });
  assert.equal(result.cars.length, 2);
  assert.deepEqual((await readEntries(t.state, result.cars[0])).map((e) => e.key), [sha256('A')]);
  assert.deepEqual((await readEntries(t.state, result.cars[1])).map((e) => e.key), [sha256('B')]);
  assert.equal(t.uploader.stored, 4);
});

test('incremental: a pin request respects CAR_MAX_FILES, and its keys can be uppercase', async () => {
  const t = setup();
  const keys: string[] = [];
  for (let i = 0; i < 50; i++) {
    const key = `abcdef00-0000-0000-0000-${String(i).padStart(12, '0')}`;
    t.source.add('compiled_contracts_metadata', key, pinnedMetadata(`m${i}`), '2025-01-01T00:00:00.000Z');
    keys.push(key.toUpperCase());
  }
  await t.state.write('pin/requests/r.json', { table: 'compiled_contracts_metadata', keys });
  const settings = config({ mode: 'incremental', incrementalStart: '2026-01-01T00:00:00.000Z', carMaxFiles: 10 });
  await pin({ ...t, config: settings });
  assert.deepEqual((await listManifests(t.state)).map((m) => m.files), [10, 10, 10, 10, 10]);
});

test('read limit: time that an upload takes does not allow faster reads after it', async () => {
  let time = 0;
  const pauses: number[] = [];
  const limiter = new RateLimiter(1000, () => time, async (ms) => {
    pauses.push(ms);
    time += ms;
  });
  for (let i = 0; i < 4; i++) {
    await limiter.wait();
    limiter.used(500); // 500 bytes at 1000 bytes per second: 500 ms
    if (i === 1) time += 60_000; // an upload
  }
  await limiter.wait();
  assert.deepEqual(pauses, [500, 500, 500]);
});

test('incremental: a new pin request with the name of a stopped one starts at its first key', async () => {
  const t = setup();
  const settings = config({ mode: 'incremental', incrementalStart: '2026-01-01T00:00:00.000Z' });
  for (let i = 0; i < 4; i++) t.source.add('sources', sha256(`s${i}`), `s${i}`, '2025-01-01T00:00:00.000Z');
  const request = (a: number, b: number) =>
    t.state.write('pin/requests/r.json', { table: 'sources', keys: [sha256(`s${a}`), sha256(`s${b}`)] });
  await request(0, 1);
  const write = t.state.write.bind(t.state);
  t.state.write = async (key, value) => {
    if (key === cursorKey('incremental') && (await t.state.list('pin/done/')).length > 0) throw new Error('stopped');
    return write(key, value);
  };
  await assert.rejects(pin({ ...t, config: settings }), /stopped/);
  t.state.write = write;
  await request(2, 3);
  await pin({ ...t, config: settings });
  const keys = [];
  for (const m of await listManifests(t.state)) for (const e of await readEntries(t.state, m.name)) keys.push(e.key);
  assert.deepEqual(keys.sort(), [0, 1, 2, 3].map((i) => sha256(`s${i}`)).sort());
});
