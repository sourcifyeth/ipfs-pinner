// The record of an upload that is not finished yet.
//
// An upload costs money, and it can stop at any point: a crash, a kill, or a
// provider that is down. So before each upload the job writes a pending
// record: which rows, in which order, and which piece CID they give. No piece
// can then exist at a provider without a record in the state store.
//
//   pending/<name>.json             the manifest without copies, and the next cursor
//   pending/<name>.entries.json.gz  the rows
//
// The next run reads its pending records first (recover):
// - It builds the same CAR file from the same rows and finishes the upload.
//   Providers that have the piece already do not get it again.
// - If a row changed or is gone, the CAR file cannot be built again. Then the
//   piece is removed from the providers, and the rows are read again from the
//   cursor, which did not move.
//
//   abandoned/<name>-<time>.json             the piece CID of such a piece
//   abandoned/<name>-<time>.entries.json.gz  its rows
//
// A transaction of the stopped run can still land after the removal. So each
// later run removes an abandoned piece again, until the record is SETTLE_MS
// old. Until then the piece does not count as removed.

import { rm } from 'node:fs/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { CarBuilder, type FinishedCar } from './car.js';
import { log } from './log.js';
import { type Entry, type Manifest, isLive, listManifests, manifestKey, writeManifest } from './manifest.js';
import { type RowSource, TABLE_NAMES } from './source.js';
import type { StateStore } from './state.js';
import type { Uploader } from './uploader.js';
import { cidToString } from './unixfs.js';

export interface Pending {
  manifest: Manifest;
  /** Written after the manifest: the position after the rows of this CAR file. */
  cursor?: { key: string; value: unknown };
}

export interface JournalDeps {
  source: RowSource;
  state: StateStore;
  uploader: Uploader;
  now?: () => Date;
}

export const entryId = (table: string, key: string) => `${table}/${key}`;
export const pendingKey = (name: string) => `pending/${name}.json`;
const pendingEntriesKey = (name: string) => `pending/${name}.entries.json.gz`;
const READ_BATCH = 1000;
/** After this time, no transaction of a stopped run can still land. */
export const SETTLE_MS = 60 * 60_000;

export interface Abandoned {
  name: string;
  mode: string;
  pieceCid: string;
  at: string;
  /** The last removal was longer than SETTLE_MS after `at`. */
  settled: boolean;
}

const pack = (entries: Entry[]) => gzipSync(JSON.stringify(entries));
const unpack = (data: Buffer) => JSON.parse(gunzipSync(data).toString('utf8')) as Entry[];

export async function listPending(state: StateStore): Promise<Pending[]> {
  const out: Pending[] = [];
  for (const key of await state.list('pending/')) {
    if (key.endsWith('.entries.json.gz')) continue;
    const pending = await state.read<Pending>(key);
    if (pending) out.push(pending);
  }
  return out;
}

export async function listAbandoned(state: StateStore): Promise<{ key: string; record: Abandoned }[]> {
  const out = [];
  for (const key of await state.list('abandoned/')) {
    if (key.endsWith('.entries.json.gz')) continue;
    const record = await state.read<Abandoned>(key);
    if (record) out.push({ key, record });
  }
  return out;
}

export async function abandonedEntries(state: StateStore, key: string): Promise<Entry[]> {
  const data = await state.readBytes(key.replace(/\.json$/, '.entries.json.gz'));
  return data ? unpack(data) : [];
}

export async function pendingEntries(state: StateStore, name: string): Promise<Entry[]> {
  const data = await state.readBytes(pendingEntriesKey(name));
  if (!data) throw new Error(`Pending record ${name} has no entries file`);
  return unpack(data);
}

/**
 * `<prefix>-<number>`, from the given number up, that no manifest and no
 * pending record has. Neither is ever overwritten.
 */
export async function freeName(state: StateStore, prefix: string, from = 0): Promise<{ name: string; seq: number }> {
  for (let seq = from; ; seq++) {
    const name = `${prefix}-${String(seq).padStart(7, '0')}`;
    const taken = (await state.readBytes(manifestKey(name))) ?? (await state.readBytes(pendingKey(name)));
    if (taken === undefined) return { name, seq };
  }
}

/** Uploads a CAR file and writes its manifest and the cursor. Safe to stop at any point. */
export async function storeCar(
  deps: JournalDeps,
  car: FinishedCar,
  entries: Entry[],
  fields: Pick<Manifest, 'name' | 'mode' | 'counts' | 'replaces'>,
  cursor?: Pending['cursor'],
): Promise<Manifest> {
  const pending: Pending = {
    manifest: {
      ...fields,
      createdAt: (deps.now?.() ?? new Date()).toISOString(),
      root: cidToString(car.root),
      files: car.files,
      rows: entries.length,
      carBytes: car.bytes,
      pieceCid: await deps.uploader.pieceCid(car),
      copies: [],
    },
    cursor,
  };
  // Entries first: a record without its entries could not be recovered.
  await deps.state.writeBytes(pendingEntriesKey(fields.name), pack(entries));
  await deps.state.write(pendingKey(fields.name), pending);
  return await uploadPending(deps, pending, entries, car);
}

async function uploadPending(deps: JournalDeps, pending: Pending, entries: Entry[], car: FinishedCar): Promise<Manifest> {
  const { name, pieceCid } = pending.manifest;
  const copies = await deps.uploader.upload(car, `${name}.car`, pieceCid);
  await rm(car.path, { force: true });
  return await finish(deps, { ...pending, manifest: { ...pending.manifest, copies } }, entries);
}

async function finish(deps: JournalDeps, pending: Pending, entries: Entry[]): Promise<Manifest> {
  const { manifest, cursor } = pending;
  await writeManifest(deps.state, manifest, entries);
  if (cursor) await deps.state.write(cursor.key, cursor.value);
  await deps.state.remove(pendingKey(manifest.name));
  await deps.state.remove(pendingEntriesKey(manifest.name));
  return manifest;
}

/**
 * Finishes or removes the uploads that an earlier run of these modes did not
 * finish. The caller holds the lock of each mode, so none of them is running.
 * One failure does not stop the others; the caller decides what to do:
 * - failed: uploads that are still not finished. Their cursor did not move.
 * - notRemoved: abandoned pieces that a provider did not remove. They do not
 *   affect the work on new rows.
 */
export async function recover(
  deps: JournalDeps,
  modes: string[],
  carPath: string,
): Promise<{ finished: Manifest[]; failed: string[]; notRemoved: string[] }> {
  const finished: Manifest[] = [];
  const failed: string[] = [];
  const notRemoved: string[] = [];
  for (const pending of await listPending(deps.state)) {
    if (!modes.includes(pending.manifest.mode)) continue;
    try {
      const manifest = await recoverOne(deps, pending, carPath);
      if (manifest) finished.push(manifest);
    } catch (error) {
      log.error('Could not finish the upload of an earlier run', { name: pending.manifest.name, error: String(error) });
      failed.push(pending.manifest.name);
    }
  }
  for (const { key, record } of await listAbandoned(deps.state)) {
    if (record.settled || !modes.includes(record.mode)) continue;
    try {
      await removeAbandoned(deps, key, record);
    } catch (error) {
      log.error('Could not remove the piece of an unfinished upload', { name: record.name, error: String(error) });
      notRemoved.push(record.name);
    }
  }
  return { finished, failed, notRemoved };
}

async function recoverOne(deps: JournalDeps, pending: Pending, carPath: string): Promise<Manifest | undefined> {
  const { manifest } = pending;
  const entries = await pendingEntries(deps.state, manifest.name);
  log.warn('An earlier run did not finish this upload', { name: manifest.name, pieceCid: manifest.pieceCid });

  // The run stopped after its manifest write: only the cursor is left.
  const written = await deps.state.read<Manifest>(manifestKey(manifest.name));
  if (written) return await finish(deps, { ...pending, manifest: written }, entries);

  const { copies, missing } = await deps.uploader.findCopies(manifest.pieceCid);
  let done: Manifest | undefined;
  if (missing.length === 0) {
    done = await finish(deps, { ...pending, manifest: { ...manifest, copies } }, entries);
  } else {
    const built = await buildCar(deps.source, entries, carPath);
    if (built && (await deps.uploader.pieceCid(built.car)) === manifest.pieceCid) {
      done = await uploadPending(deps, pending, entries, built.car);
    } else if (built) {
      await rm(built.car.path, { force: true });
    }
  }
  if (done) {
    log.info('Finished the upload of an earlier run', { name: manifest.name });
    return done;
  }

  // The rows changed. Record the piece before the pending record goes away.
  const at = (deps.now?.() ?? new Date()).toISOString();
  const key = `abandoned/${manifest.name}-${at}.json`;
  await deps.state.writeBytes(key.replace(/\.json$/, '.entries.json.gz'), pack(entries));
  const record: Abandoned = { name: manifest.name, mode: manifest.mode, pieceCid: manifest.pieceCid, at, settled: false };
  await deps.state.write(key, record);
  await deps.state.remove(pendingKey(manifest.name));
  await deps.state.remove(pendingEntriesKey(manifest.name));
  log.warn('The rows of an unfinished upload changed, so its piece is removed', { name: manifest.name });
  return undefined;
}

async function removeAbandoned(deps: JournalDeps, key: string, record: Abandoned): Promise<void> {
  // No name: a later CAR file can have the same name, and even be the same piece.
  const pieceKeptFor = await otherUser(deps.state, { name: '', pieceCid: record.pieceCid });
  const transactions = pieceKeptFor ? [] : await deps.uploader.removePiece(record.pieceCid, []);
  const age = (deps.now?.() ?? new Date()).getTime() - Date.parse(record.at);
  if (age >= SETTLE_MS) await deps.state.write(key, { ...record, settled: true } satisfies Abandoned);
  log.info('Removed the piece of an unfinished upload', {
    name: record.name,
    pieceCid: record.pieceCid,
    pieceKeptFor,
    transactions,
    settled: age >= SETTLE_MS,
  });
}

/**
 * Another live CAR file, or a pending upload, that is the same piece. Such a
 * piece must stay at the providers. Two CAR files are the same piece when
 * they have the same files in the same order, also when their rows differ.
 */
export async function otherUser(
  state: StateStore,
  { name, pieceCid }: Pick<Manifest, 'name' | 'pieceCid'>,
): Promise<string | undefined> {
  const live = (await listManifests(state)).filter(isLive);
  const pending = (await listPending(state)).map((p) => p.manifest);
  return [...live, ...pending].find((m) => m.pieceCid === pieceCid && m.name !== name)?.name;
}

/**
 * Builds a CAR file from the given rows, in the given order. The rows are
 * read again from the database. Rows that are gone are left out. Returns
 * undefined when no row is left.
 */
export async function buildCar(
  source: RowSource,
  wanted: Entry[],
  path: string,
): Promise<{ car: FinishedCar; entries: Entry[]; gone: Entry[] } | undefined> {
  const entries: Entry[] = [];
  const gone: Entry[] = [];
  let car: CarBuilder | undefined;
  for (let i = 0; i < wanted.length; i += READ_BATCH) {
    const batch = wanted.slice(i, i + READ_BATCH);
    const rows = new Map<string, Buffer>();
    for (const table of TABLE_NAMES) {
      const keys = batch.filter((e) => e.table === table).map((e) => e.key);
      for (const row of await source.readByKeys(table, keys)) rows.set(entryId(table, row.key), row.content);
    }
    for (const entry of batch) {
      const content = rows.get(entryId(entry.table, entry.key));
      if (!content) {
        gone.push(entry);
        continue;
      }
      car ??= new CarBuilder(path);
      const cid = cidToString(car.addFile(content));
      if (cid !== entry.cid) {
        log.warn('Row content changed since the upload', { table: entry.table, key: entry.key, was: entry.cid, now: cid });
      }
      entries.push({ table: entry.table, key: entry.key, cid, bytes: content.length });
    }
  }
  return car ? { car: car.finish(), entries, gone } : undefined;
}
