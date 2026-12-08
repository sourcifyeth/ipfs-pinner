// Decides which metadata files to pin.
//
// The goal is that the IPFS hash at the end of a contract's bytecode resolves
// to its metadata.json. solc writes into the metadata which hash it puts into
// the bytecode, so the decision needs only the metadata text itself:
//
// - solc before 0.6.0 always wrote a Swarm hash (bzzr0 or bzzr1).
// - From 0.6.0, settings.metadata.bytecodeHash selects the hash. The default
//   is "ipfs". "bzzr1" and "none" give no IPFS hash.
// - From 0.8.18, settings.metadata.appendCBOR = false removes the CBOR part,
//   so the bytecode has no hash at all.
// - Vyper and other languages write no metadata hash.
//
// Swarm hashes are not pinned: the Sourcify team decided not to support Swarm.

export type SkipReason = 'invalid-json' | 'not-solidity' | 'swarm' | 'no-ipfs-hash' | 'no-cbor';

export type Decision = { pin: true } | { pin: false; reason: SkipReason };

interface MetadataFields {
  language?: unknown;
  compiler?: { version?: unknown };
  settings?: { metadata?: { bytecodeHash?: unknown; appendCBOR?: unknown } };
}

/** Major and minor version of a solc version string such as "0.8.26+commit.8a97fa7a". */
function majorMinor(version: string): [number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\./.exec(version);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

export function decideMetadata(text: string): Decision {
  let metadata: MetadataFields;
  try {
    metadata = JSON.parse(text);
  } catch {
    return { pin: false, reason: 'invalid-json' };
  }
  if (metadata === null || typeof metadata !== 'object') {
    return { pin: false, reason: 'invalid-json' };
  }
  if (metadata.language !== 'Solidity') return { pin: false, reason: 'not-solidity' };

  const version =
    typeof metadata.compiler?.version === 'string'
      ? majorMinor(metadata.compiler.version)
      : undefined;
  if (!version) return { pin: false, reason: 'invalid-json' };
  const [major, minor] = version;
  if (major === 0 && minor < 6) return { pin: false, reason: 'swarm' };

  const settings = metadata.settings?.metadata;
  if (settings?.appendCBOR === false) return { pin: false, reason: 'no-cbor' };
  const bytecodeHash = settings?.bytecodeHash ?? 'ipfs';
  if (bytecodeHash === 'ipfs') return { pin: true };
  if (bytecodeHash === 'bzzr1' || bytecodeHash === 'bzzr0') return { pin: false, reason: 'swarm' };
  return { pin: false, reason: 'no-ipfs-hash' };
}
