import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { listManifests } from '../src/manifest.js';
import { type ChainView, monitor } from '../src/monitor.js';
import { cursorKey, pin } from '../src/pin.js';
import { cidFromString } from '../src/unixfs.js';
import { addFixtureRows, config, readCar, setup } from './helpers.js';

const NOW = new Date('2026-12-01T12:00:00.000Z');

/**
 * A pinned state, plus fakes for the chain, the providers' gateways and
 * IPNI. Each fault can be switched on.
 */
async function world(faults: {
  dataSetDown?: boolean;
  pieceMissing?: boolean;
  gatewayDown?: string;
  wrongBytes?: boolean;
  ipniMissing?: string;
  runwayDays?: number;
  sessionDays?: number;
  oneCopy?: boolean;
  /** Each provider answers 429 to this many requests first. */
  rateLimited?: number;
  /** Every provider request answers 429. */
  alwaysRateLimited?: boolean;
  fil?: number;
  /** The state store is empty, as with a wrong STATE_BUCKET. */
  emptyState?: boolean;
  noCursor?: boolean;
  cursorAt?: string;
  pendingSince?: string;
  /** The unpin mode removed this piece, but the data set still has it. */
  removedPieceActive?: boolean;
  /** A provider has a piece that no record names. */
  unknownPiece?: boolean;
  /** The unknown piece belongs to an upload that was abandoned at this time. */
  abandonedAt?: string;
} = {}) {
  const t = setup();
  addFixtureRows(t.source, '2026-11-30T12:00:00.000Z');
  const settings = config({ mode: 'incremental', incrementalStart: '2025-01-01T00:00:00.000Z' });
  await pin({ ...t, config: settings, now: () => new Date('2026-12-01T00:00:00.000Z') });
  const [manifest] = await listManifests(t.state);
  if (faults.oneCopy) {
    manifest.copies = manifest.copies.slice(0, 1);
    await t.state.write(`manifests/${manifest.name}.json`, manifest);
  }

  if (faults.noCursor) await t.state.remove(cursorKey('incremental'));
  if (faults.cursorAt) {
    await t.state.write(cursorKey('incremental'), { positions: { sources: faults.cursorAt }, done: {}, seq: 1 });
  }
  if (faults.pendingSince) {
    await t.state.write('pending/x.json', { manifest: { ...manifest, name: 'x', createdAt: faults.pendingSince } });
  }
  if (faults.abandonedAt) {
    const record = { name: 'x', mode: 'backfill', pieceCid: 'unknown-piece', at: faults.abandonedAt, settled: false };
    await t.state.write('abandoned/x.json', record);
  }
  if (faults.removedPieceActive) {
    const removal = { at: NOW.toISOString(), transactions: ['0x1'] };
    await t.state.write('manifests/old.json', { ...manifest, name: 'old', pieceCid: 'old-piece', removal });
  }

  const chain: ChainView = {
    async dataSet() {
      const pieces = new Map(faults.pieceMissing ? [] : [[manifest.pieceCid, 'ACTIVE'], ['old-piece', 'ACTIVE']]);
      return { live: !faults.dataSetDown, pieces };
    },
    async storedPieces() {
      return new Set([manifest.pieceCid, ...(faults.unknownPiece ? ['unknown-piece'] : [])]);
    },
    async filBalance() {
      return faults.fil ?? 5;
    },
    async runwayDays() {
      return faults.runwayDays ?? 200;
    },
    async sessionExpiry() {
      return new Date(NOW.getTime() + (faults.sessionDays ?? 300) * 86_400_000);
    },
  };

  const limited = new Map<string, number>();
  const fakeFetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'cid.contact') {
      const hosts = ['provider-1.test', 'provider-2.test'].filter((h) => h !== faults.ipniMissing);
      return new Response(JSON.stringify({ Providers: hosts.map((h) => ({ Addrs: [`/dns/${h}/tcp/443/https`] })) }));
    }
    const provider = url.hostname.replace('provider-', '').replace('.test', '');
    if (url.hostname === faults.gatewayDown) return new Response('', { status: 502 });
    if (faults.alwaysRateLimited) return new Response('', { status: 429 });
    if ((limited.get(provider) ?? 0) < (faults.rateLimited ?? 0)) {
      limited.set(provider, (limited.get(provider) ?? 0) + 1);
      return new Response('', { status: 429, headers: { 'Retry-After': '1' } });
    }
    const car = readCar(join(t.dir, 'providers', `provider-${provider}`, `${manifest.pieceCid}.car`));
    const block = car.blocks.get(cidFromString(url.pathname.replace('/ipfs/', '')).toString('hex'));
    if (!block) return new Response('', { status: 404 });
    return new Response(new Uint8Array(faults.wrongBytes ? Buffer.from('wrong') : block));
  }) as typeof fetch;

  return monitor({
    config: settings,
    state: faults.emptyState ? setup().state : t.state,
    chain,
    fetch: fakeFetch,
    now: () => NOW,
    random: () => 0.5,
    sleep: async () => {},
  });
}

test('monitor passes when every check holds', async () => {
  const report = await world();
  assert.deepEqual(report.failures, []);
  assert.ok(report.checked.files > 0);
});

test('monitor passes when a provider answers 429 at first, and then serves the block', async () => {
  const report = await world({ rateLimited: 2 });
  assert.deepEqual(report.failures, []);
});

test('monitor passes while the next runs still remove an abandoned piece', async () => {
  const report = await world({ unknownPiece: true, abandonedAt: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual(report.failures, []);
});

const FAULTS: [string, Parameters<typeof world>[0], string][] = [
  ['a provider keeps answering 429', { alwaysRateLimited: true }, 'Provider does not serve the block for the CID'],
  ['data set is not live', { dataSetDown: true }, 'Data set is not live'],
  ['piece is gone from the data set', { pieceMissing: true }, 'Piece is not active in the data set'],
  ['one provider gateway is down', { gatewayDown: 'provider-2.test' }, 'Provider does not serve the block for the CID'],
  ['a provider serves wrong bytes', { wrongBytes: true }, 'Provider does not serve the block for the CID'],
  ['IPNI does not list a provider', { ipniMissing: 'provider-1.test' }, 'IPNI does not list the provider for the CID'],
  ['payment runway is short', { runwayDays: 10 }, 'Payment runway is short: top up the Filecoin Pay deposit'],
  ['session key expires soon', { sessionDays: 5 }, 'Session key expires soon: the wallet owner must renew it'],
  ['the state store is empty', { emptyState: true }, 'There are no CAR files in the state store'],
  ['the incremental job never ran', { noCursor: true }, 'The incremental job never ran'],
  ['the incremental cursor is old', { cursorAt: '2026-01-01 00:00:00.123456+00' }, 'The incremental job is behind'],
  ['the cursor time cannot be read', { cursorAt: 'yesterday' }, 'The incremental job is behind'],
  ['an upload is stuck', { pendingSince: '2026-11-20T00:00:00.000Z' }, 'An upload did not finish for too long'],
  ['a removed piece is active', { removedPieceActive: true }, 'A removed piece is still in the data set'],
  ['the wallet has little FIL', { fil: 0.05 }, 'The owner wallet has too little FIL: uploads stop below 0.1 FIL'],
  ['a stored piece has no record', { unknownPiece: true }, 'A piece is stored that no CAR file record names'],
  ['an abandoned piece stays stored', { unknownPiece: true, abandonedAt: '2026-11-20T00:00:00.000Z' }, 'A piece is stored that no CAR file record names'],
  ['only one copy', { oneCopy: true }, 'CAR file is not at the expected providers'],
];

for (const [name, faults, message] of FAULTS) {
  test(`monitor fails when ${name}`, async () => {
    const report = await world(faults);
    assert.equal(report.ok, false);
    assert.ok(report.failures.includes(message), JSON.stringify(report.failures));
  });
}
