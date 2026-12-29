// Builds e2e/seed.json from the public Sourcify API: for each row of the
// BigQuery sample (e2e/sample.sql output), the stored metadata text, the
// sources, the on-chain and the recompiled runtime bytecode.
//
// npx tsx e2e/fetch.ts sample.json e2e/seed.json

import { readFileSync, writeFileSync } from 'node:fs';

const [input, output] = process.argv.slice(2);
const sample = JSON.parse(readFileSync(input, 'utf8'));
const out = [];
for (const r of sample) {
  const response = await fetch(`https://sourcify.dev/server/v2/contract/${r.chain_id}/${r.address}?fields=all`);
  if (!response.ok) throw new Error(`${r.address}: HTTP ${response.status}`);
  const d = await response.json();
  const [path, name] = [
    d.compilation.fullyQualifiedName.slice(0, d.compilation.fullyQualifiedName.lastIndexOf(':')),
    d.compilation.name,
  ];
  out.push({
    compilation_id: r.compilation_id,
    address: r.address,
    non_ascii: r.non_ascii,
    // The metadata text exactly as the database stores it.
    metadata_text: d.stdJsonOutput.contracts[path][name].metadata,
    sources: Object.fromEntries(Object.entries(d.sources).map(([p, s]) => [p, (s as { content: string }).content])),
    onchain: d.runtimeBytecode.onchainBytecode,
    recompiled: d.runtimeBytecode.recompiledBytecode,
    language: d.compilation.language,
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
}
writeFileSync(output, JSON.stringify(out));
console.log(`${out.length} contracts`);
