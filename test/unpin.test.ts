import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { listManifests, readEntries } from '../src/manifest.js';
import { pin } from '../src/pin.js';
import { unpin } from '../src/unpin.js';
import { cidToString } from '../src/unixfs.js';
import { PINNED_METADATA, addFixtureRows, config, reachable, setup } from './helpers.js';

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
  await assert.rejects(unpin(t), /No CAR file ever had some rows/);
  assert.ok((await listManifests(t.state)).find((m) => m.name === old.name)!.removal);
  await assert.rejects(unpin(t), /No CAR file ever had some rows/);

  await t.state.write('unpin/requests/case-6.json', { ...request, allowMissing: true });
  const result = await unpin(t);
  assert.deepEqual(result.missingKeys, [`compiled_contracts_metadata/${wrong}`]);
  const done = await t.state.read<{ removed: string[]; missing: string[] }>('unpin/done/case-6.json');
  assert.deepEqual(done?.removed, [REMOVED]);
  assert.deepEqual(done?.missing, [wrong]);
});
