import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CarBuilder, DIR_FANOUT } from '../src/car.js';
import { cidFromString, cidToString } from '../src/unixfs.js';
import { links, readCar, reachable } from './helpers.js';

test('a CAR file with more files than DIR_FANOUT has one subdirectory per DIR_FANOUT files', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'car-')), 'big.car');
  const car = new CarBuilder(path);
  const cids: string[] = [];
  for (let i = 0; i < DIR_FANOUT * 2 + 5; i++) cids.push(cidToString(car.addFile(Buffer.from(`file ${i}`))));
  const finished = car.finish();
  assert.equal(finished.files, DIR_FANOUT * 2 + 5);

  const { root, blocks } = readCar(path);
  assert.equal(links(blocks.get(root.toString('hex'))!).length, 3);
  const found = reachable(path);
  for (const cid of cids) assert.ok(found.has(cidFromString(cid).toString('hex')));
});

test('a file that is already in the CAR file is not written again', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'car-')), 'dup.car');
  const car = new CarBuilder(path);
  const a = car.addFile(Buffer.from('same'));
  const b = car.addFile(Buffer.from('same'));
  assert.deepEqual(a, b);
  const finished = car.finish();
  assert.equal(finished.files, 1);
  // One file block, one subdirectory, one root.
  assert.equal(readCar(path).blocks.size, 3);
});

test('CID text and bytes convert both ways', () => {
  const cid = 'QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH';
  assert.equal(cidToString(cidFromString(cid)), cid);
  assert.throws(() => cidFromString('Qm0invalid'));
});
