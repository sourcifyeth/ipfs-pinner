import assert from 'node:assert/strict';
import { cpSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { listPending } from '../src/journal.js';
import { isLive, listManifests, readEntries } from '../src/manifest.js';
import { pin } from '../src/pin.js';
import { unpin } from '../src/unpin.js';
import { cidToString } from '../src/unixfs.js';
import { PINNED_METADATA, addFixtureRows, config, pinnedMetadata, reachable, setup, sha256, uuid } from './helpers.js';

const REMOVED = PINNED_METADATA[1];

async function pinnedSetup() {
  const t = setup();
  addFixtureRows(t.source);
  await pin({ ...t, config: config({ mode: 'backfill' }) });
  const [old] = await listManifests(t.state);
  const removedCid = (await readEntries(t.state, old.name)).find((e) => e.key === REMOVED)!.cid;
  return { t, old, removedCid };
}

test('unpin: rebuilds the CAR file without the deleted row and removes the old piece at both providers', async () => {
  const { t, old, removedCid } = await pinnedSetup();
  t.source.remove('compiled_contracts_metadata', REMOVED);
  await t.state.write('unpin/requests/case-1.json', {
    table: 'compiled_contracts_metadata',
    keys: [REMOVED, PINNED_METADATA[0]],
    reason: 'test',
  });

  const result = await unpin(t);
  assert.equal(result.removedKeys, 1);
  assert.deepEqual(result.keptKeys, [`compiled_contracts_metadata/${PINNED_METADATA[0]}`]);
  assert.deepEqual(result.replaced, [old.name]);

  const manifests = await listManifests(t.state);
  const oldNow = manifests.find((m) => m.name === old.name)!;
  const replacement = manifests.find((m) => m.replaces === old.name)!;
  assert.equal(oldNow.replacedBy, replacement.name);
  assert.equal(oldNow.removal?.transactions.length, 2);

  // The old piece is gone at both providers; the new one is at both.
  for (const provider of ['1', '2']) {
    assert.deepEqual(await t.uploader.pieces(provider), [replacement.pieceCid]);
    const path = join(t.dir, 'providers', `provider-${provider}`, `${replacement.pieceCid}.car`);
    const cids = [...reachable(path)].map((hex) => cidToString(Buffer.from(hex, 'hex')));
    assert.ok(!cids.includes(removedCid), 'the removed file is not in the new CAR file');
  }
  const entries = await readEntries(t.state, replacement.name);
  assert.equal(entries.length, 4);
  assert.ok(entries.every((e) => e.key !== REMOVED));

  // The request is closed with its result, and a new run does nothing.
  assert.deepEqual(await t.state.list('unpin/requests/'), []);
  const done = await t.state.read<{ removed: string[]; kept: string[] }>('unpin/done/case-1.json');
  assert.deepEqual(done?.removed, [REMOVED]);
  assert.deepEqual(done?.kept, [PINNED_METADATA[0]]);
  assert.equal((await unpin(t)).requests, 0);
});

test('unpin: a crash after the upload of the replacement does not upload it twice', async () => {
  const { t, old } = await pinnedSetup();
  t.source.remove('compiled_contracts_metadata', REMOVED);
  await t.state.write('unpin/requests/case-2.json', { table: 'compiled_contracts_metadata', keys: [REMOVED] });

  const removePiece = t.uploader.removePiece.bind(t.uploader);
  t.uploader.removePiece = async () => {
    throw new Error('chain is down');
  };
  await assert.rejects(unpin(t));
  assert.equal(t.uploader.stored, 4);

  t.uploader.removePiece = removePiece;
  const result = await unpin(t);
  assert.deepEqual(result.replaced, [old.name]);
  assert.equal(t.uploader.stored, 4, 'no second upload of the replacement');
  const replacements = (await listManifests(t.state)).filter((m) => m.replaces === old.name);
  assert.equal(replacements.length, 1);
});

test('unpin: a key whose row still exists stays pinned', async () => {
  const { t } = await pinnedSetup();
  await t.state.write('unpin/requests/case-3.json', { table: 'compiled_contracts_metadata', keys: [REMOVED] });
  const result = await unpin(t);
  assert.equal(result.removedKeys, 0);
  assert.deepEqual(result.replaced, []);
  assert.equal(t.uploader.stored, 2);
});

test('unpin: keys can be uppercase or have 0x', async () => {
  const { t, old } = await pinnedSetup();
  const source = t.source.rows.find((r) => r.table === 'sources')!;
  t.source.remove('sources', source.key);
  await t.state.write('unpin/requests/case-4.json', { table: 'sources', keys: [`0x${source.key.toUpperCase()}`] });
  const result = await unpin(t);
  assert.deepEqual(result.replaced, [old.name]);
  assert.deepEqual(result.missingKeys, []);
});

test('unpin: a key that is not a key of the table stops the run before any change', async () => {
  const { t } = await pinnedSetup();
  await t.state.write('unpin/requests/case-5.json', { table: 'compiled_contracts_metadata', keys: ['0x79b3'] });
  await assert.rejects(unpin(t), /is not a key of the table/);
  assert.equal((await t.state.list('unpin/requests/')).length, 1);
});

test('unpin: a key that no CAR file had is an error, and the request stays open', async () => {
  const { t, old } = await pinnedSetup();
  t.source.remove('compiled_contracts_metadata', REMOVED);
  const wrong = '99999999-0000-0000-0000-000000000000';
  const request = { table: 'compiled_contracts_metadata', keys: [REMOVED, wrong] };
  await t.state.write('unpin/requests/case-6.json', request);
  // The correct key is removed also in this run. The next run knows that.
  await assert.rejects(unpin(t), /no CAR file ever had some rows/);
  assert.ok((await listManifests(t.state)).find((m) => m.name === old.name)!.removal);
  await assert.rejects(unpin(t), /no CAR file ever had some rows/);

  await t.state.write('unpin/requests/case-6.json', { ...request, allowMissing: true });
  const result = await unpin(t);
  assert.deepEqual(result.missingKeys, [`compiled_contracts_metadata/${wrong}`]);
  const done = await t.state.read<{ removed: string[]; missing: string[] }>('unpin/done/case-6.json');
  assert.deepEqual(done?.removed, [REMOVED]);
  assert.deepEqual(done?.missing, [wrong]);
});

/** Six rows in three CAR files, and one request per CAR file. */
async function threeCars() {
  const t = setup();
  const table = 'compiled_contracts_metadata' as const;
  for (let i = 1; i <= 6; i++) t.source.add(table, uuid(i), pinnedMetadata(`m${i}`), '2026-01-01T00:00:00.000Z');
  await pin({ ...t, config: config({ carMaxFiles: 2 }) });
  const remove = async (i: number) => {
    t.source.remove(table, uuid(i));
    await t.state.write(`unpin/requests/${i}.json`, { table, keys: [uuid(i)] });
  };
  return { t, remove };
}

test('unpin: a provider that refuses a removal does not block the other provider or later requests', async () => {
  const { t, remove } = await threeCars();
  t.uploader.stuck.add('1');
  await remove(1);
  await assert.rejects(unpin(t), /1\.json stays open/);
  assert.equal((await t.uploader.pieces('1')).length, 4, 'provider 1 still has the old piece');
  assert.equal((await t.uploader.pieces('2')).length, 3, 'provider 2 removed it');

  // A second request, for another CAR file, is worked on although the first still fails.
  await remove(3);
  await assert.rejects(unpin(t));
  assert.equal((await t.uploader.pieces('2')).length, 3);
  const stored = t.uploader.stored;
  await assert.rejects(unpin(t));
  assert.equal(t.uploader.stored, stored, 'a repeated run stores nothing again');
  assert.equal((await t.state.list('unpin/requests/')).length, 2);

  t.uploader.stuck.clear();
  await unpin(t);
  assert.deepEqual(await t.state.list('unpin/requests/'), []);
  assert.deepEqual(await t.uploader.pieces('1'), await t.uploader.pieces('2'));
  assert.equal((await t.uploader.pieces('1')).length, 3);
});

test('unpin: a provider that takes no uploads keeps all affected requests open, and nothing gets lost', async () => {
  const { t, remove } = await threeCars();
  t.uploader.down.add('2');
  await remove(1);
  await remove(3);
  await assert.rejects(unpin(t));
  assert.deepEqual((await listPending(t.state)).map((p) => p.manifest.name), ['unpin-0000000', 'unpin-0000001']);
  assert.equal((await t.state.list('unpin/requests/')).length, 2);
  await assert.rejects(unpin(t));
  assert.equal((await listPending(t.state)).length, 2);

  t.uploader.down.clear();
  await unpin(t);
  assert.deepEqual(await t.state.list('unpin/requests/'), []);
  const live = (await listManifests(t.state)).filter(isLive);
  assert.deepEqual(live.map((m) => m.pieceCid).sort(), await t.uploader.pieces('2'));
  assert.deepEqual(await t.uploader.pieces('1'), await t.uploader.pieces('2'));
});

test('unpin: a transaction that lands late does not leave the removed file online', async () => {
  const t = setup();
  const settings = config({ mode: 'incremental', incrementalStart: '2026-01-01T00:00:00.000Z' });
  for (const text of ['A', 'B']) t.source.add('sources', sha256(text), text, '2026-02-01T00:00:00.000Z');
  // The upload stops before the piece can be seen.
  t.uploader.down = new Set(['1', '2']);
  await assert.rejects(pin({ ...t, config: settings }));
  const [{ manifest }] = await listPending(t.state);
  t.uploader.down.clear();

  t.source.remove('sources', sha256('A'));
  await t.state.write('unpin/requests/a.json', { table: 'sources', keys: [sha256('A')] });
  await assert.rejects(unpin(t), /a\.json stays open/);

  // Now the transaction lands: the piece with the file is at provider 1.
  const other = setup();
  for (const text of ['A', 'B']) other.source.add('sources', sha256(text), text, '2026-02-01T00:00:00.000Z');
  await pin({ ...other, config: settings });
  const path = (dir: string) => join(dir, 'providers', 'provider-1', `${manifest.pieceCid}.car`);
  mkdirSync(join(t.dir, 'providers', 'provider-1'), { recursive: true });
  cpSync(path(other.dir), path(t.dir));

  await unpin({ ...t, now: () => new Date(Date.now() + 2 * 3_600_000) });
  assert.deepEqual(await t.uploader.pieces('1'), []);
  assert.deepEqual(await t.state.list('unpin/requests/'), []);
});

test('an abandoned piece stays when a later CAR file with the same name is the same piece', async () => {
  const t = setup();
  const settings = config({ mode: 'incremental', incrementalStart: '2026-01-01T00:00:00.000Z' });
  const row = t.source.add('compiled_contracts_metadata', uuid(1), pinnedMetadata('x'), '2026-02-01T00:00:00.000Z');
  const text = row.content;
  t.uploader.down.add('2');
  await assert.rejects(pin({ ...t, config: settings }));
  // The text changes, so the piece is abandoned. Then it changes back.
  row.content = Buffer.from(pinnedMetadata('y'));
  await assert.rejects(pin({ ...t, config: settings }));
  row.content = text;
  t.uploader.down.clear();
  for (const hours of [0, 2, 4]) await pin({ ...t, config: settings, now: () => new Date(Date.now() + hours * 3_600_000) });
  const live = (await listManifests(t.state)).filter(isLive);
  assert.deepEqual(await t.uploader.pieces('1'), [...new Set(live.map((m) => m.pieceCid))].sort());
  assert.deepEqual(await t.uploader.pieces('2'), await t.uploader.pieces('1'));
});

test('daily run: an abandoned piece that a provider does not remove does not stop new rows, but the run fails', async () => {
  const t = setup();
  const settings = config({ mode: 'incremental', incrementalStart: '2026-01-01T00:00:00.000Z' });
  for (const text of ['A', 'B']) t.source.add('sources', sha256(text), text, '2026-02-01T00:00:00.000Z');
  t.uploader.down.add('2');
  await assert.rejects(pin({ ...t, config: settings }));
  t.uploader.down.clear();
  t.source.remove('sources', sha256('A'));
  t.uploader.stuck.add('1');
  for (const day of [2, 3]) {
    t.source.add('sources', sha256(`day ${day}`), `day ${day}`, `2026-02-0${day}T00:00:00.000Z`);
    await assert.rejects(pin({ ...t, config: settings }), /new rows are done, but .* incremental-0000000/);
  }
  assert.equal((await listManifests(t.state)).length, 2);

  t.uploader.stuck.clear();
  await pin({ ...t, config: settings });
  assert.deepEqual(await t.uploader.pieces('1'), await t.uploader.pieces('2'));
});
