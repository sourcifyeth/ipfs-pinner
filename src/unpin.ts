// The unpin mode. Sourcify sometimes deletes a verification, for example on
// a legal request. Then its files must leave IPFS too.
//
// A piece on Filecoin cannot be changed, only removed. So for each CAR file
// that holds a removed row, this mode:
//   1. builds a new CAR file from the other rows of that CAR file,
//   2. uploads it, and writes its manifest ("replaces": the old one),
//   3. schedules the removal of the old piece at each provider.
//
// A request is a JSON file in unpin/requests/:
//   { "table": "compiled_contracts_metadata", "keys": ["<uuid>", ...], "reason": "..." }
// A key is only unpinned when its row is gone from the database. This stops
// a wrong request from removing live data. Done requests move to unpin/done/
// with the result.
//
// Every step can run again after a crash: a CAR file that was already rebuilt
// is found by its "replaces" field and is not uploaded twice.

import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CarBuilder } from './car.js';
import { log } from './log.js';
import {
  type Entry,
  type Manifest,
  isLive,
  listManifests,
  manifestKey,
  readEntries,
  writeManifest,
} from './manifest.js';
import { type RowSource, type TableName, TABLE_NAMES } from './source.js';
import type { StateStore } from './state.js';
import type { Uploader } from './uploader.js';
import { cidToString } from './unixfs.js';

interface Request {
  table: TableName;
  keys: string[];
  reason?: string;
}

export interface UnpinResult {
  requests: number;
  removedKeys: number;
  keptKeys: string[];
  replaced: string[];
}

export interface UnpinDeps {
  source: RowSource;
  state: StateStore;
  uploader: Uploader;
  workDir?: string;
  now?: () => Date;
}

const id = (table: string, key: string) => `${table}/${key}`;
const READ_BATCH = 1000;

export async function unpin(deps: UnpinDeps): Promise<UnpinResult> {
  const { source, state, uploader } = deps;
  const now = deps.now ?? (() => new Date());
  const result: UnpinResult = { requests: 0, removedKeys: 0, keptKeys: [], replaced: [] };

  // 1. Read the requests. Keep only keys whose rows are gone.
  const requestKeys = (await state.list('unpin/requests/')).filter((k) => k.endsWith('.json'));
  if (requestKeys.length === 0) {
    log.info('No unpin requests');
    return result;
  }
  const remove = new Set<string>();
  const outcome = new Map<string, { removed: string[]; kept: string[] }>();
  for (const key of requestKeys) {
    const request = await state.read<Request>(key);
    if (!request || !(TABLE_NAMES as readonly string[]).includes(request.table) || !Array.isArray(request.keys)) {
      throw new Error(`Unpin request ${key} is not valid`);
    }
    const existing = new Set((await source.readByKeys(request.table, request.keys)).map((r) => r.key));
    const removed = request.keys.filter((k) => !existing.has(k));
    const kept = request.keys.filter((k) => existing.has(k));
    for (const k of removed) remove.add(id(request.table, k));
    for (const k of kept) {
      result.keptKeys.push(id(request.table, k));
      log.warn('Row still exists in the database, so it stays pinned', { table: request.table, key: k });
    }
    outcome.set(key, { removed, kept });
  }
  result.requests = requestKeys.length;
  result.removedKeys = remove.size;

  // 2. Find the live CAR files that hold a removed row.
  const manifests = await listManifests(state);
  const affected: { manifest: Manifest; entries: Entry[] }[] = [];
  for (const manifest of manifests.filter(isLive)) {
    if (manifest.replacedBy) {
      // A crash after the upload of its replacement: only the removal is left.
      affected.push({ manifest, entries: [] });
      continue;
    }
    const entries = await readEntries(state, manifest.name);
    if (entries.some((e) => remove.has(id(e.table, e.key)))) affected.push({ manifest, entries });
  }

  let seq = (await state.read<{ seq: number }>('cursors/unpin.json'))?.seq ?? 0;
  for (const { manifest, entries } of affected) {
    // 3. Build and upload the replacement, unless that already happened.
    let replacement = manifests.find((m) => m.replaces === manifest.name);
    if (!replacement && !manifest.replacedBy) {
      replacement = await rebuild(deps, manifest, entries, remove, `unpin-${String(seq).padStart(7, '0')}`, now);
      seq++;
      await state.write('cursors/unpin.json', { seq });
    }
    if (replacement) {
      manifest.replacedBy = replacement.name;
      await state.write(manifestKey(manifest.name), manifest);
    }

    // 4. Remove the old piece at each provider.
    const transactions = await uploader.removePiece(manifest.pieceCid, manifest.copies);
    manifest.removal = { at: now().toISOString(), transactions };
    await state.write(manifestKey(manifest.name), manifest);
    result.replaced.push(manifest.name);
    log.info('Removed a CAR file from the providers', {
      name: manifest.name,
      pieceCid: manifest.pieceCid,
      replacedBy: manifest.replacedBy ?? null,
      transactions,
    });
  }

  // 5. Close the requests.
  for (const key of requestKeys) {
    const done = key.replace('unpin/requests/', 'unpin/done/');
    await state.move(key, done);
    const request = await state.read<Request>(done);
    await state.write(done, { ...request, doneAt: now().toISOString(), ...outcome.get(key) });
  }
  log.info('Unpin finished', { ...result, keptKeys: result.keptKeys.length });
  return result;
}

/**
 * Builds a CAR file from the rows of the old one that are not removed. The
 * rows are read again from the database, in the old order. Returns undefined
 * when no row is left.
 */
async function rebuild(
  deps: UnpinDeps,
  old: Manifest,
  entries: Entry[],
  remove: Set<string>,
  name: string,
  now: () => Date,
): Promise<Manifest | undefined> {
  const keep = entries.filter((e) => !remove.has(id(e.table, e.key)));
  const rows = new Map<string, Buffer>();
  for (const table of TABLE_NAMES) {
    const keys = keep.filter((e) => e.table === table).map((e) => e.key);
    for (let i = 0; i < keys.length; i += READ_BATCH) {
      for (const row of await deps.source.readByKeys(table, keys.slice(i, i + READ_BATCH))) {
        rows.set(id(table, row.key), row.content);
      }
    }
  }

  let car: CarBuilder | undefined;
  const newEntries: Entry[] = [];
  const counts: Record<string, number> = {};
  for (const entry of keep) {
    const content = rows.get(id(entry.table, entry.key));
    if (!content) {
      // Deleted without a request. It leaves IPFS with this CAR file too.
      log.warn('Row is gone without an unpin request', { table: entry.table, key: entry.key });
      continue;
    }
    car ??= new CarBuilder(join(deps.workDir ?? tmpdir(), `ipfs-pinner-unpin-${process.pid}.car`));
    const cid = cidToString(car.addFile(content));
    if (cid !== entry.cid) {
      log.warn('Row content changed since the upload', { table: entry.table, key: entry.key, was: entry.cid, now: cid });
    }
    newEntries.push({ ...entry, cid, bytes: content.length });
    counts[entry.table] = (counts[entry.table] ?? 0) + 1;
  }
  if (!car) return undefined;

  const finished = car.finish();
  const upload = await deps.uploader.upload(finished, `${name}.car`);
  const manifest: Manifest = {
    name,
    mode: 'unpin',
    createdAt: now().toISOString(),
    root: cidToString(finished.root),
    files: finished.files,
    rows: newEntries.length,
    carBytes: finished.bytes,
    pieceCid: upload.pieceCid,
    copies: upload.copies,
    counts,
    replaces: old.name,
  };
  await writeManifest(deps.state, manifest, newEntries);
  await rm(finished.path, { force: true });
  log.info('Uploaded a replacement CAR file', { name, replaces: old.name, rows: newEntries.length });
  return manifest;
}
