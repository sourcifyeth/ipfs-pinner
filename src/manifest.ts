// One manifest per uploaded CAR file. It says which rows are in the CAR
// file, and where the providers keep it. The unpin mode and the monitor read
// the manifests; nothing else does.
//
// manifests/<name>.json          summary, copies, history
// manifests/<name>.entries.json.gz  one entry per row: table, key, CID

import { gunzipSync, gzipSync } from 'node:zlib';
import type { StateStore } from './state.js';
import type { TableName } from './source.js';
import type { PieceCopy } from './uploader.js';

export interface Entry {
  table: TableName;
  key: string;
  /** CIDv0 text ("Qm..."). */
  cid: string;
  bytes: number;
}

export interface Manifest {
  name: string;
  mode: string;
  createdAt: string;
  /** Root CID of the CAR file. */
  root: string;
  /** Distinct files in the CAR file. */
  files: number;
  rows: number;
  carBytes: number;
  pieceCid: string;
  copies: PieceCopy[];
  /** Rows per table, and metadata rows that the rule skipped, per reason. */
  counts: Record<string, number>;
  /** For a CAR file that the unpin mode rebuilt: the manifest that it replaces. */
  replaces?: string;
  /** Set when the unpin mode replaced this CAR file. */
  replacedBy?: string;
  /** Set when the piece removal was scheduled at the providers. */
  removal?: {
    at: string;
    transactions: string[];
    /**
     * The piece itself stays, because this other live CAR file is the same
     * piece. Then no removal was scheduled.
     */
    pieceKeptFor?: string;
  };
}

export const manifestKey = (name: string) => `manifests/${name}.json`;
export const entriesKey = (name: string) => `manifests/${name}.entries.json.gz`;

export async function writeManifest(state: StateStore, manifest: Manifest, entries?: Entry[]): Promise<void> {
  // Entries first: a manifest without its entries would confuse the unpin mode.
  if (entries) {
    await state.writeBytes(entriesKey(manifest.name), gzipSync(JSON.stringify(entries)));
  }
  await state.write(manifestKey(manifest.name), manifest);
}

export async function readEntries(state: StateStore, name: string): Promise<Entry[]> {
  const data = await state.readBytes(entriesKey(name));
  if (!data) throw new Error(`Manifest ${name} has no entries file`);
  return JSON.parse(gunzipSync(data).toString('utf8')) as Entry[];
}

/** All manifests, oldest name first. */
export async function listManifests(state: StateStore): Promise<Manifest[]> {
  const keys = (await state.list('manifests/')).filter(
    (key) => key.endsWith('.json') && !key.endsWith('.entries.json.gz'),
  );
  const out: Manifest[] = [];
  for (const key of keys) {
    const manifest = await state.read<Manifest>(key);
    if (manifest) out.push(manifest);
  }
  return out;
}

/** Manifests whose CAR files the providers still keep. */
export const isLive = (manifest: Manifest) => manifest.removal === undefined;
