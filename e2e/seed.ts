// Loads e2e/seed.json (real contracts from the public Sourcify API) into the
// local test database, the same way that the Sourcify server stores them:
// the metadata text goes into the json column unchanged.
//
// seed.json: [{ compilation_id, address, metadata_text, sources, onchain, recompiled, language }]

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';

const seed = JSON.parse(readFileSync(process.argv[2] ?? 'e2e/seed.json', 'utf8'));
const client = new pg.Client();
await client.connect();
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();

let metadata = 0;
let sources = 0;
for (const c of seed) {
  const code = Buffer.from(c.recompiled.slice(2), 'hex');
  await client.query('INSERT INTO code (code_hash, code) VALUES ($1, $2) ON CONFLICT DO NOTHING', [sha256(code), code]);
  await client.query(
    'INSERT INTO compiled_contracts (id, language, runtime_code_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [c.compilation_id, c.language.toLowerCase(), sha256(code)],
  );
  const m = await client.query(
    'INSERT INTO compiled_contracts_metadata (compilation_id, metadata) VALUES ($1, $2::json) ON CONFLICT DO NOTHING',
    [c.compilation_id, c.metadata_text],
  );
  metadata += m.rowCount ?? 0;
  for (const content of Object.values(c.sources) as string[]) {
    const s = await client.query(
      'INSERT INTO sources (source_hash, content) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [sha256(content), content],
    );
    sources += s.rowCount ?? 0;
  }
}
console.log(JSON.stringify({ metadata, sources }));
await client.end();
