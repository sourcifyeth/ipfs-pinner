import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decideMetadata } from '../src/rule.js';

// Real metadata files from the Sourcify test fixtures, one per case.
const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('pins solc >= 0.6.0 with the default IPFS hash (contract 0x79b3…0E91, solc 0.8.26)', () => {
  assert.deepEqual(decideMetadata(fixture('metadata.json')), { pin: true });
});

test('pins a nightly build with an IPFS hash', () => {
  assert.deepEqual(decideMetadata(fixture('rule/solc-0.8.22-nightly.json')), { pin: true });
});

test('skips solc before 0.6.0, which always wrote a Swarm hash', () => {
  assert.deepEqual(decideMetadata(fixture('rule/solc-0.4.26.json')), {
    pin: false,
    reason: 'swarm',
  });
});

test('skips bytecodeHash "bzzr1"', () => {
  assert.deepEqual(decideMetadata(fixture('rule/solc-0.6.0-bzzr1.json')), {
    pin: false,
    reason: 'swarm',
  });
});

test('skips bytecodeHash "none"', () => {
  assert.deepEqual(decideMetadata(fixture('rule/solc-0.7.0-none.json')), {
    pin: false,
    reason: 'no-ipfs-hash',
  });
});

test('skips appendCBOR false', () => {
  assert.deepEqual(decideMetadata(fixture('rule/solc-0.8.28-no-cbor.json')), {
    pin: false,
    reason: 'no-cbor',
  });
});

test('skips Vyper', () => {
  const vyper = JSON.stringify({ language: 'Vyper', compiler: { version: '0.3.10' } });
  assert.deepEqual(decideMetadata(vyper), { pin: false, reason: 'not-solidity' });
});

test('skips text that is not JSON, or has no compiler version', () => {
  assert.deepEqual(decideMetadata('{"language":'), { pin: false, reason: 'invalid-json' });
  assert.deepEqual(decideMetadata('null'), { pin: false, reason: 'invalid-json' });
  assert.deepEqual(decideMetadata('{"language":"Solidity"}'), {
    pin: false,
    reason: 'invalid-json',
  });
});
