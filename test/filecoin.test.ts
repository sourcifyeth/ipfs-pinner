import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strongestStatus } from '../src/chain.js';
import type { FinishedCar } from '../src/car.js';
import { type FilecoinApi, type Piece, isOpen } from '../src/filecoin-api.js';
import { FilecoinUploader } from '../src/filecoin.js';

const CAR = { path: '/x', root: Buffer.alloc(34), files: 1, bytes: 1 } satisfies FinishedCar;

/** Providers 1 and 2 with data sets 10 and 20. */
function chain() {
  const sets = new Map<bigint, { providerId: string; open: boolean; pieces: Piece[] }>([
    [10n, { providerId: '1', open: true, pieces: [] }],
    [20n, { providerId: '2', open: true, pieces: [] }],
  ]);
  const world = {
    sets,
    adds: [] as string[][],
    removes: [] as [bigint, bigint[]][],
    /** Runs in each pause. */
    onPause: undefined as (() => void) | undefined,
    store(providerId: string, status = 'ACTIVE') {
      const [, set] = [...sets].find(([, s]) => s.providerId === providerId)!;
      set.pieces.push({ id: BigInt(set.pieces.length), cid: 'P', status });
    },
    count: (id: bigint) => sets.get(id)!.pieces.length,
  };
  const copy = (providerId: string) => ({ providerId, dataSetId: `${providerId}0`, pieceId: '0', retrievalUrl: 'u' });
  const api: FilecoinApi = {
    pieceCid: async () => 'P',
    ourDataSets: async () =>
      [...sets].map(([id, s]) => ({ id, providerId: s.providerId, open: s.open, retrievalUrl: () => 'u' })),
    dataSet: async (id) => structuredClone(sets.get(id)),
    ready: async () => {},
    async add(_car, _name, providerIds) {
      world.adds.push(providerIds);
      for (const id of providerIds) world.store(id);
      return { pieceCid: 'P', copies: providerIds.map(copy), failed: [], ipniValidated: true };
    },
    async remove(id, pieceIds) {
      world.removes.push([id, pieceIds]);
      for (const p of sets.get(id)!.pieces) if (pieceIds.includes(p.id)) p.status = 'PENDING_REMOVAL';
      return { transaction: `0x${id}`, success: true };
    },
  };
  const uploader = new FilecoinUploader(api, ['1', '2'], async () => world.onPause?.());
  return { world, api, uploader, copy };
}

test('upload: only to the provider without a copy', async () => {
  const { world, uploader } = chain();
  world.store('1');
  const copies = await uploader.upload(CAR, 'x', 'P');
  assert.deepEqual(world.adds, [['2']]);
  assert.deepEqual(copies.map((c) => c.providerId).sort(), ['1', '2']);
});

test('upload: a provider that is reported as failed, but whose transaction lands later, is not paid twice', async () => {
  const { world, api, uploader, copy } = chain();
  api.add = async (_car, _name, providerIds) => {
    world.adds.push(providerIds);
    world.store('1');
    world.onPause = () => {
      world.store('2');
      world.onPause = undefined;
    };
    return { pieceCid: 'P', copies: [copy('1')], failed: [{ providerId: '2', error: 'timeout' }], ipniValidated: true };
  };
  assert.equal((await uploader.upload(CAR, 'x', 'P')).length, 2);
  assert.deepEqual([world.adds.length, world.count(10n), world.count(20n)], [1, 1, 1]);
});

test('upload: an attempt that throws, but whose transactions land in the pause, is not paid twice', async () => {
  const { world, api, uploader } = chain();
  api.add = async (_car, _name, providerIds) => {
    world.adds.push(providerIds);
    world.onPause = () => {
      for (const id of providerIds) world.store(id);
      world.onPause = undefined;
    };
    throw new Error('timeout');
  };
  assert.equal((await uploader.upload(CAR, 'x', 'P')).length, 2);
  assert.deepEqual([world.adds.length, world.count(10n), world.count(20n)], [1, 1, 1]);
});

test('upload: stops, without another attempt, when the chain cannot be read', async () => {
  const { world, api, uploader } = chain();
  const { ourDataSets } = api;
  let reads = 0;
  api.ourDataSets = async () => {
    if (++reads > 1) throw new Error('RPC is down');
    return ourDataSets();
  };
  api.add = async (_car, _name, providerIds) => {
    world.adds.push(providerIds);
    throw new Error('timeout');
  };
  await assert.rejects(uploader.upload(CAR, 'x', 'P'), /RPC is down/);
  assert.equal(world.adds.length, 1);
});

test('upload: fails after 3 attempts, and for a wrong piece CID', async () => {
  const { world, api, uploader } = chain();
  api.add = async (_car, _name, providerIds) => {
    world.adds.push(providerIds);
    return { pieceCid: 'OTHER', copies: [], failed: [], ipniValidated: true };
  };
  await assert.rejects(uploader.upload(CAR, 'x', 'P'), /no copy at providers 1, 2 after 3 attempts/);
  assert.equal(world.adds.length, 3);
});

test('a terminated data set does not count as a copy, but its piece is removed too', async () => {
  const { world, uploader } = chain();
  world.store('1');
  world.store('2');
  world.sets.get(20n)!.open = false;
  assert.deepEqual((await uploader.findCopies('P')).missing, ['2']);
  assert.equal((await uploader.removePiece('P', [])).length, 2);
  assert.equal(isOpen({ isLive: true, pdpEndEpoch: 0n }), true);
  assert.equal(isOpen({ isLive: true, pdpEndEpoch: 9n }), false);
  assert.equal(isOpen({ isLive: false, pdpEndEpoch: 0n }), false);
});

test('remove: every ID of the piece, also one that the provider does not list, but not one that is scheduled', async () => {
  const { world, uploader } = chain();
  world.store('1');
  world.store('1', 'ONCHAIN_ORPHANED');
  world.store('1', 'PENDING_REMOVAL');
  world.store('1');
  await uploader.removePiece('P', []);
  assert.deepEqual(world.removes, [[10n, [0n, 1n, 3n]]]);
});

test('remove: an error at one provider does not keep the copy at the other, and is reported', async () => {
  const { world, api, uploader } = chain();
  world.store('1');
  world.store('2');
  const { remove } = api;
  api.remove = async (id, pieceIds) => {
    if (id === 10n) throw new Error('provider 1 does not answer');
    return remove(id, pieceIds);
  };
  await assert.rejects(uploader.removePiece('P', []), /data set 10: .*does not answer/);
  assert.equal(world.sets.get(20n)!.pieces[0].status, 'PENDING_REMOVAL');
});

test('remove: a reverted transaction, or a piece that stays active, is an error', async () => {
  const { world, api, uploader } = chain();
  world.store('1');
  api.remove = async () => ({ transaction: '0x1', success: false });
  await assert.rejects(uploader.removePiece('P', []), /failed on-chain/);
  api.remove = async () => ({ transaction: '0x1', success: true });
  await assert.rejects(uploader.removePiece('P', []), /still active/);
});

test('remove: a data set that is gone needs no removal', async () => {
  const { uploader, copy } = chain();
  assert.deepEqual(await uploader.removePiece('P', [{ ...copy('3'), dataSetId: '99' }]), []);
});

test('piece status: one active ID is enough', () => {
  const piece = (id: bigint, status: string) => ({ id, cid: 'P', status });
  for (const order of [
    ['ACTIVE', 'PENDING_REMOVAL'],
    ['PENDING_REMOVAL', 'ONCHAIN_ORPHANED', 'ACTIVE', 'OFFCHAIN_ORPHANED'],
  ]) {
    assert.equal(strongestStatus(order.map((s, i) => piece(BigInt(i), s))).get('P'), 'ACTIVE');
  }
});
