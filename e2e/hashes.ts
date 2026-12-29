// Compares the hash of each stored metadata text with the hash in the on-chain bytecode.
import { readFileSync } from 'node:fs';
import { AuxdataStyle, decode } from '@ethereum-sourcify/bytecode-utils';
import { buildFile, cidToString } from '../src/unixfs.js';
const seed = JSON.parse(readFileSync(process.argv[2] ?? 'e2e/seed.json', 'utf8'));
for (const c of seed) {
  const onchain = decode(c.onchain, AuxdataStyle.SOLIDITY).ipfs;
  const stored = cidToString(buildFile(Buffer.from(c.metadata_text)).cid);
  console.log(c.address, c.non_ascii ? 'non-ascii' : 'ascii    ', onchain === stored ? 'MATCH' : `DIFFERS (onchain ${onchain})`);
}
