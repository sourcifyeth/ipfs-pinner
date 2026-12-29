import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type pg from 'pg';
import { PgSource, normalizeKeys } from '../src/source.js';

/** A database client whose queries give the next result, or throw it. */
function database(results: (Error | string)[]) {
  const clients: (EventEmitter & { ended: boolean })[] = [];
  const create = () => {
    const client = Object.assign(new EventEmitter(), {
      ended: false,
      connect: async () => {},
      end: async () => void (client.ended = true),
      query: async (text: string) => {
        if (text.startsWith('SET')) return { rows: [] };
        const next = results.shift()!;
        if (next instanceof Error) throw next;
        return { rows: [{ t: next }] };
      },
    });
    clients.push(client);
    return client as unknown as pg.Client;
  };
  return { clients, connect: () => PgSource.connect(create, { pause: async () => {} }) };
}

test('database: a connection that ends during an upload does not end the process', async () => {
  const { clients, connect } = database(['one', 'two']);
  const source = await connect();
  assert.equal(await source.timeMinus(0), 'one');
  clients[0].emit('error', new Error('terminating connection due to administrator command'));
  assert.equal(await source.timeMinus(0), 'two');
  assert.equal(clients.length, 2);
});

test('database: a query that loses its connection runs again on a new one', async () => {
  const lost = Object.assign(new Error('terminating connection'), { code: '57P01' });
  const { clients, connect } = database([lost, new Error('Connection terminated unexpectedly'), 'ok']);
  assert.equal(await (await connect()).timeMinus(0), 'ok');
  assert.equal(clients.length, 3);
  assert.ok(clients[0].ended);
});

test('database: another error is not repeated, and a lost connection only 5 times', async () => {
  const syntax = Object.assign(new Error('syntax error'), { code: '42601' });
  const one = database([syntax, 'ok']);
  await assert.rejects((await one.connect()).timeMinus(0), /syntax error/);
  assert.equal(one.clients.length, 1);
  const lost = () => Object.assign(new Error('terminating connection'), { code: '57P01' });
  const many = database(Array.from({ length: 9 }, lost));
  await assert.rejects((await many.connect()).timeMinus(0), /terminating/);
  assert.equal(many.clients.length, 5);
});

test('keys: one form for each key, and an error for a wrong one', () => {
  const hash = 'ab'.repeat(32);
  assert.deepEqual(normalizeKeys('sources', [`0x${hash.toUpperCase()}`, `\\x${hash}`, hash]), [hash]);
  for (const wrong of ['', 'ab', `${hash}0`, null]) assert.throws(() => normalizeKeys('sources', [wrong]), /not a key/);
  assert.throws(() => normalizeKeys('compiled_contracts_metadata', [hash]), /not a key/);
});
