// The end-to-end check of the goal: for each contract in seed.json, a fresh
// IPFS node fetches the metadata by the hash in the ON-CHAIN bytecode, and
// each source file by the IPFS URL in that metadata. The bytes must equal the
// database rows.
//
// Needs a Kubo node with an empty block store (KUBO_API, default
// http://127.0.0.1:5101) and the database (PG* variables).

import { readFileSync } from 'node:fs';
import { AuxdataStyle, decode } from '@ethereum-sourcify/bytecode-utils';
import pg from 'pg';

const kubo = process.env.KUBO_API ?? 'http://127.0.0.1:5101';
const timeout = process.env.FETCH_TIMEOUT ?? '180s';
const seed = JSON.parse(readFileSync(process.argv[2] ?? 'e2e/seed.json', 'utf8'));
const client = new pg.Client();
await client.connect();

/** Fetches a file by CID. Up to 3 tries: right after an upload, a lookup can time out. */
async function cat(cid: string): Promise<Buffer | string> {
  let last = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    const response = await fetch(`${kubo}/api/v0/cat?arg=${cid}&timeout=${timeout}`, { method: 'POST' });
    const body = Buffer.from(await response.arrayBuffer());
    if (response.ok) return body;
    last = `HTTP ${response.status}: ${body.toString().slice(0, 200)}`;
    console.log(`retry ${cid} after ${last}`);
  }
  return last;
}

let ok = 0;
let failed = 0;
const done = new Set<string>();
for (const c of seed) {
  if (done.has(c.compilation_id)) continue;
  done.add(c.compilation_id);
  const cid = decode(c.onchain, AuxdataStyle.SOLIDITY).ipfs as string;
  const row = await client.query(
    'SELECT metadata::text AS text FROM compiled_contracts_metadata WHERE compilation_id = $1',
    [c.compilation_id],
  );
  const expected = Buffer.from(row.rows[0].text);
  const started = Date.now();
  const got = await cat(cid);
  const match = Buffer.isBuffer(got) && got.equals(expected);
  console.log(`${match ? 'OK  ' : 'FAIL'} metadata ${c.address} ${cid} ${Date.now() - started} ms ${match ? '' : String(got).slice(0, 120)}`);
  match ? ok++ : failed++;

  const metadata = JSON.parse(expected.toString('utf8'));
  for (const [path, source] of Object.entries(metadata.sources) as [string, { urls?: string[] }][]) {
    const url = source.urls?.find((u) => u.startsWith('dweb:/ipfs/'));
    if (!url) continue;
    const sourceCid = url.slice('dweb:/ipfs/'.length);
    const content = Buffer.from(c.sources[path] ?? '', 'utf8');
    const file = await cat(sourceCid);
    const same = Buffer.isBuffer(file) && file.equals(content);
    if (!same) console.log(`FAIL source ${path} ${sourceCid} ${Buffer.isBuffer(file) ? 'bytes differ' : file}`);
    same ? ok++ : failed++;
  }
}
console.log(JSON.stringify({ ok, failed }));
await client.end();
process.exit(failed === 0 ? 0 : 1);
