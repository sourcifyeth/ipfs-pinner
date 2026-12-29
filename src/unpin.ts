// The unpin mode. Sourcify sometimes deletes a verification, for example on
// a legal request. Then its files must leave IPFS too.
//
// A piece on Filecoin cannot be changed, only removed. So for each CAR file
// that holds a removed row, this mode:
//   1. builds a new CAR file from the other rows of that CAR file,
//   2. uploads it, and writes its manifest ("replaces": the old one),
//   3. schedules the removal of the old piece at each provider.
//
// If another row still has the same file, the new CAR file can be the same
// piece as the old one. Then the piece stays, and only the manifest changes.
//
// A request is a JSON file in unpin/requests/:
//   { "table": "compiled_contracts_metadata", "keys": ["<uuid>", ...], "reason": "..." }
// A key is only unpinned when its row is gone from the database. This stops
// a wrong request from removing live data. Done requests move to unpin/done/
// with the result.
//
// A key that no CAR file ever had is an error, because it can be a typing
// error. The request then stays open. If the key is correct (for example a
// metadata row that the pin rule skipped), add "allowMissing": true.
//
// Every step can run again after a stop. The caller holds the locks of all
// modes, so no pin run can add a removed row at the same time.

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abandonedEntries, buildCar, entryId, freeName, otherUser, recover, storeCar } from './journal.js';
import { log } from './log.js';
import { type Entry, type Manifest, isLive, listManifests, manifestKey, readEntries } from './manifest.js';
import { type RowSource, type TableName, TABLE_NAMES, normalizeKeys } from './source.js';
import type { StateStore } from './state.js';
import type { Uploader } from './uploader.js';

interface Request {
  table: TableName;
  keys: string[];
  reason?: string;
  allowMissing?: boolean;
}

interface OpenRequest {
  key: string;
  request: Request;
  /** Rows that are gone: their files must leave IPFS. */
  removed: string[];
  /** Rows that still exist: they stay pinned. */
  kept: string[];
}

export interface UnpinResult {
  requests: number;
  removedKeys: number;
  keptKeys: string[];
  /** Removed rows that no CAR file ever had. */
  missingKeys: string[];
  replaced: string[];
}

export interface UnpinDeps {
  source: RowSource;
  state: StateStore;
  uploader: Uploader;
  workDir?: string;
  now?: () => Date;
}

const REQUESTS = 'unpin/requests/';

export async function unpin(deps: UnpinDeps): Promise<UnpinResult> {
  const { source, state, uploader } = deps;
  const now = deps.now ?? (() => new Date());
  const carPath = join(deps.workDir ?? tmpdir(), `ipfs-pinner-unpin-${process.pid}.car`);
  const result: UnpinResult = { requests: 0, removedKeys: 0, keptKeys: [], missingKeys: [], replaced: [] };

  // 1. Read all requests before any change, so a wrong one stops the run here.
  const requests: OpenRequest[] = [];
  for (const key of (await state.list(REQUESTS)).filter((k) => k.endsWith('.json'))) {
    const request = await state.read<Request>(key);
    if (!request || !(TABLE_NAMES as readonly string[]).includes(request.table) || !Array.isArray(request.keys)) {
      throw new Error(`Unpin request ${key} is not valid`);
    }
    const keys = normalizeKeys(request.table, request.keys);
    const existing = new Set((await source.readByKeys(request.table, keys)).map((r) => r.key));
    requests.push({
      key,
      request,
      removed: keys.filter((k) => !existing.has(k)),
      kept: keys.filter((k) => existing.has(k)),
    });
  }

  // 2. Finish what an earlier run left, also of the pin modes. Then every
  //    piece at the providers has a manifest, and step 3 finds each copy.
  await recover(deps, ['incremental', 'backfill', 'unpin'], carPath);
  for (const manifest of await listManifests(state)) {
    // The replacement is there, but the old piece was not removed yet.
    if (manifest.replaces) await retire(deps, manifest.replaces, manifest.name, result);
  }
  if (requests.length === 0) {
    log.info('No unpin requests');
    return result;
  }

  const remove = new Set<string>();
  for (const { request, removed, kept } of requests) {
    for (const key of removed) remove.add(entryId(request.table, key));
    for (const key of kept) {
      result.keptKeys.push(entryId(request.table, key));
      log.warn('Row still exists in the database, so it stays pinned', { table: request.table, key });
    }
  }
  result.requests = requests.length;
  result.removedKeys = remove.size;

  // 3. Rebuild each live CAR file that holds a removed row.
  const found = new Set<string>();
  const note = (entries: Entry[]) => {
    const hits = entries.map((e) => entryId(e.table, e.key)).filter((id) => remove.has(id));
    for (const id of hits) found.add(id);
    return hits.length > 0;
  };
  const manifests = await listManifests(state);
  for (const manifest of manifests.filter(isLive)) {
    const entries = await readEntries(state, manifest.name);
    if (!note(entries)) continue;
    const keep = entries.filter((e) => !remove.has(entryId(e.table, e.key)));
    const built = await buildCar(source, keep, carPath);
    let replacement: string | undefined;
    if (built) {
      for (const entry of built.gone) {
        // Deleted without a request. It leaves IPFS with this CAR file too.
        log.warn('Row is gone without an unpin request', { table: entry.table, key: entry.key });
      }
      const counts: Record<string, number> = {};
      for (const entry of built.entries) counts[entry.table] = (counts[entry.table] ?? 0) + 1;
      const { name } = await freeName(state, 'unpin');
      await storeCar(deps, built.car, built.entries, { name, mode: 'unpin', counts, replaces: manifest.name });
      log.info('Stored a replacement CAR file', { name, replaces: manifest.name, rows: built.entries.length });
      replacement = name;
    }
    await retire(deps, manifest.name, replacement, result);
  }

  // 4. A removed row that no live CAR file had: an earlier run removed it, or
  //    it was never pinned.
  if (found.size < remove.size) {
    for (const manifest of manifests.filter((m) => !isLive(m))) note(await readEntries(state, manifest.name));
    note(await abandonedEntries(state));
  }
  result.missingKeys = [...remove].filter((id) => !found.has(id));

  // 5. Close the requests.
  const open: string[] = [];
  for (const { key, request, removed, kept } of requests) {
    const missing = removed.filter((k) => !found.has(entryId(request.table, k)));
    if (missing.length > 0) {
      log.warn('No CAR file ever had these rows', { request: key, table: request.table, keys: missing });
      if (!request.allowMissing) {
        open.push(key);
        continue;
      }
    }
    // The result first, so that a stop between the two steps loses nothing.
    await state.write(key.replace(REQUESTS, 'unpin/done/'), {
      ...request,
      doneAt: now().toISOString(),
      removed: removed.filter((k) => !missing.includes(k)),
      kept,
      missing,
    });
    await state.remove(key);
  }
  log.info('Unpin finished', { ...result, keptKeys: result.keptKeys.length });
  if (open.length > 0) {
    throw new Error(
      `No CAR file ever had some rows of ${open.join(', ')}. Correct the keys, or add "allowMissing": true to the request`,
    );
  }
  return result;
}

/** Removes the piece of a CAR file that is replaced, unless another live CAR file is the same piece. */
async function retire(
  deps: UnpinDeps,
  name: string,
  replacedBy: string | undefined,
  result: UnpinResult,
): Promise<void> {
  const manifest = await deps.state.read<Manifest>(manifestKey(name));
  if (!manifest || !isLive(manifest)) return;
  const pieceKeptFor = await otherUser(deps.state, manifest);
  const transactions = pieceKeptFor ? [] : await deps.uploader.removePiece(manifest.pieceCid, manifest.copies);
  const at = (deps.now?.() ?? new Date()).toISOString();
  await deps.state.write(manifestKey(name), {
    ...manifest,
    replacedBy,
    removal: { at, transactions, pieceKeptFor },
  } satisfies Manifest);
  result.replaced.push(name);
  log.info(pieceKeptFor ? 'Replaced a CAR file; its piece stays' : 'Removed a CAR file from the providers', {
    name,
    pieceCid: manifest.pieceCid,
    replacedBy: replacedBy ?? null,
    pieceKeptFor,
    transactions,
  });
}
