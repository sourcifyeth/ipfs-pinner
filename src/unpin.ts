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
// If one provider or one CAR file fails, the run works on the others, keeps
// the affected requests open, and fails at the end.
//
// Every step can run again after a stop. The caller holds the locks of all
// modes, so no pin run can add a removed row at the same time.

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  abandonedEntries,
  buildCar,
  entryId,
  freeName,
  listAbandoned,
  listPending,
  otherUser,
  pendingEntries,
  recover,
  storeCar,
} from './journal.js';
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
  const { source, state } = deps;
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
  //    piece at the providers has a manifest, and step 4 finds each copy.
  //    From here on, one failure does not stop the work on the other CAR
  //    files: a provider that is down must not block every takedown.
  const recovered = await recover(deps, ['incremental', 'backfill', 'unpin'], carPath);
  const failed = [...recovered.failed, ...recovered.notRemoved];
  const attempt = async (name: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      log.error('Could not unpin from a CAR file', { name, error: String(error) });
      failed.push(name);
    }
  };

  // 3. The replacement is there, but the old piece was not removed yet.
  for (const { name, replaces } of await listManifests(state)) {
    if (replaces) await attempt(replaces, () => retire(deps, replaces, name, result));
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
  const hits = (entries: Entry[]) => entries.map((e) => entryId(e.table, e.key)).filter((id) => remove.has(id));

  // 4. Rebuild each live CAR file that holds a removed row. A CAR file that
  //    already has a replacement, finished or not, only waits for its removal.
  if (remove.size > 0) {
    const replaced = new Set([
      ...(await listManifests(state)).map((m) => m.replaces),
      ...(await listPending(state)).map((p) => p.manifest.replaces),
    ]);
    for (const manifest of (await listManifests(state)).filter((m) => isLive(m) && !replaced.has(m.name))) {
      const entries = await readEntries(state, manifest.name);
      if (hits(entries).length > 0) await attempt(manifest.name, () => replace(deps, manifest, entries, remove, carPath, result));
    }
  }

  // 5. Where are the removed rows now? Read the state again. A row that a
  //    live, pending or unsettled piece still has is not removed yet. A row
  //    that only removed pieces had is done.
  const still = new Set<string>();
  const known = new Set<string>();
  if (remove.size > 0) {
    for (const manifest of await listManifests(state)) {
      for (const id of hits(await readEntries(state, manifest.name))) (isLive(manifest) ? still : known).add(id);
    }
    for (const { manifest } of await listPending(state)) {
      for (const id of hits(await pendingEntries(state, manifest.name))) still.add(id);
    }
    for (const { key, record } of await listAbandoned(state)) {
      for (const id of hits(await abandonedEntries(state, key))) (record.settled ? known : still).add(id);
    }
  }
  result.missingKeys = [...remove].filter((id) => !still.has(id) && !known.has(id));

  // 6. Close the requests that are done.
  const problems: string[] = [];
  if (failed.length > 0) problems.push(`Failed for ${[...new Set(failed)].join(', ')}.`);
  for (const { key, request, removed, kept } of requests) {
    const waiting = removed.filter((k) => still.has(entryId(request.table, k)));
    if (waiting.length > 0) {
      problems.push(`${key} stays open: ${waiting.length} rows are not removed everywhere yet. Run unpin again, one hour later if nothing failed.`);
      continue;
    }
    const missing = removed.filter((k) => result.missingKeys.includes(entryId(request.table, k)));
    if (missing.length > 0) {
      log.warn('No CAR file ever had these rows', { request: key, table: request.table, keys: missing });
      if (!request.allowMissing) {
        problems.push(`${key} stays open: no CAR file ever had some rows. Correct the keys, or add "allowMissing": true.`);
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
  if (problems.length > 0) throw new Error(problems.join(' '));
  return result;
}

/** Stores a new CAR file without the removed rows, and then removes the old piece. */
async function replace(
  deps: UnpinDeps,
  old: Manifest,
  entries: Entry[],
  remove: Set<string>,
  carPath: string,
  result: UnpinResult,
): Promise<void> {
  const keep = entries.filter((e) => !remove.has(entryId(e.table, e.key)));
  const built = await buildCar(deps.source, keep, carPath);
  let replacement: string | undefined;
  if (built) {
    for (const entry of built.gone) {
      // Deleted without a request. It leaves IPFS with this CAR file too.
      log.warn('Row is gone without an unpin request', { table: entry.table, key: entry.key });
    }
    const counts: Record<string, number> = {};
    for (const entry of built.entries) counts[entry.table] = (counts[entry.table] ?? 0) + 1;
    const { name } = await freeName(deps.state, 'unpin');
    await storeCar(deps, built.car, built.entries, { name, mode: 'unpin', counts, replaces: old.name });
    log.info('Stored a replacement CAR file', { name, replaces: old.name, rows: built.entries.length });
    replacement = name;
  }
  await retire(deps, old.name, replacement, result);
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
