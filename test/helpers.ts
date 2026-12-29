// Shared test helpers: a config, real fixture rows, and a CAR file reader.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../src/config.js';
import { MemorySource } from '../src/source.js';
import { DirStateStore } from '../src/state.js';
import { DirUploader } from '../src/uploader.js';

export const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

export function config(overrides: Partial<Config> = {}): Config {
  return {
    mode: 'backfill',
    tables: ['sources', 'compiled_contracts_metadata'],
    batchRows: 2,
    carMaxFiles: 1000,
    carMaxBytes: 1024 * 1024 * 1024,
    maxBytesPerSecond: 0,
    lagMinutes: 15,
    maxRunMinutes: 0,
    network: 'calibration',
    providerIds: [1n, 2n],
    monitorSample: 10,
    minRunwayDays: 30,
    minSessionDays: 30,
    minFil: 0.2,
    ...overrides,
  };
}

export const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** A compilation id. */
export const uuid = (n: number) => `${String(n).padStart(8, '0')}-0000-0000-0000-000000000000`;

/** Metadata text that the pin rule accepts. */
export const pinnedMetadata = (text: string) =>
  JSON.stringify({ compiler: { version: '0.8.26+commit.8a97fa7a' }, language: 'Solidity', settings: {}, text });

/** A fresh state folder, fake providers and an in-memory database. */
export function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'pinner-test-'));
  return {
    dir,
    state: new DirStateStore(join(dir, 'state')),
    uploader: new DirUploader(join(dir, 'providers')),
    source: new MemorySource(),
    workDir: dir,
  };
}

/**
 * The real metadata files from the fixtures: 0x79b3…0E91 and a nightly
 * build are pinned; 0.4.26, bzzr1, "none" and appendCBOR false are skipped.
 */
export function addFixtureRows(source: MemorySource, createdAt = '2026-01-01T00:00:00.000Z') {
  const sol = fixture('LaunchToken.sol');
  source.add('sources', sha256(sol), sol, createdAt);
  source.add('sources', sha256('contract A {}'), 'contract A {}', createdAt);
  source.add('sources', sha256('// Café ☕'), '// Café ☕', createdAt);
  const metadata: [string, string][] = [
    ['11111111-0000-0000-0000-000000000001', 'metadata.json'],
    ['11111111-0000-0000-0000-000000000002', 'rule/solc-0.8.22-nightly.json'],
    ['11111111-0000-0000-0000-000000000003', 'rule/solc-0.4.26.json'],
    ['11111111-0000-0000-0000-000000000004', 'rule/solc-0.6.0-bzzr1.json'],
    ['11111111-0000-0000-0000-000000000005', 'rule/solc-0.7.0-none.json'],
    ['11111111-0000-0000-0000-000000000006', 'rule/solc-0.8.28-no-cbor.json'],
  ];
  for (const [key, file] of metadata) source.add('compiled_contracts_metadata', key, fixture(file), createdAt);
}

export const PINNED_METADATA = ['11111111-0000-0000-0000-000000000001', '11111111-0000-0000-0000-000000000002'];

function readVarint(bytes: Buffer, offset: number): [number, number] {
  let value = 0;
  let shift = 0;
  while (true) {
    const byte = bytes[offset++];
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return [value, offset];
    shift += 7;
  }
}

/** Reads a CAR file: the root CID and every block, keyed by CID hex. */
export function readCar(path: string): { root: Buffer; blocks: Map<string, Buffer> } {
  const bytes = readFileSync(path);
  const [headerLength, start] = readVarint(bytes, 0);
  const header = bytes.subarray(start, start + headerLength);
  // The root CID follows the tag 42 bytes 0xd8 0x2a 0x58 0x23 0x00.
  const at = header.indexOf(Buffer.from([0xd8, 0x2a, 0x58, 0x23, 0x00]));
  const root = header.subarray(at + 5, at + 5 + 34);
  const blocks = new Map<string, Buffer>();
  let offset = start + headerLength;
  while (offset < bytes.length) {
    const [length, next] = readVarint(bytes, offset);
    const cid = bytes.subarray(next, next + 34);
    const data = bytes.subarray(next + 34, next + length);
    blocks.set(cid.toString('hex'), data);
    offset = next + length;
  }
  return { root: Buffer.from(root), blocks };
}

/** Links of a dag-pb block: field 2, each with the hash in field 1. */
export function links(block: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let offset = 0;
  while (offset < block.length) {
    const tag = block[offset++];
    const [length, next] = readVarint(block, offset);
    const body = block.subarray(next, next + length);
    offset = next + length;
    if (tag === 0x12) {
      const [hashLength, hashStart] = readVarint(body, 1);
      out.push(Buffer.from(body.subarray(hashStart, hashStart + hashLength)));
    }
  }
  return out;
}

/** Every CID that can be reached from the root of a CAR file. Throws on a missing block. */
export function reachable(path: string): Set<string> {
  const { root, blocks } = readCar(path);
  const seen = new Set<string>();
  const walk = (cid: Buffer) => {
    const hex = cid.toString('hex');
    if (seen.has(hex)) return;
    const block = blocks.get(hex);
    if (!block) throw new Error(`Block ${hex} is missing from the CAR file`);
    if (sha256(block) !== hex.slice(4)) throw new Error(`Block ${hex} has wrong bytes`);
    seen.add(hex);
    for (const link of links(block)) walk(link);
  };
  walk(root);
  return seen;
}
