// The incremental and backfill modes. One run reads rows from both tables,
// packs them into one CAR file, uploads it, writes its manifest, and then
// moves the cursor.
//
// The cursor moves only after a successful upload. A run can stop at any
// point: journal.ts records each upload before it starts, and the next run
// finishes it first. The caller holds the lock of the mode (lock.ts).
//
// A long run (the backfill) flushes a CAR file when it reaches CAR_MAX_FILES
// or CAR_MAX_BYTES, and continues with a new one.

import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CarBuilder } from './car.js';
import type { Config } from './config.js';
import { freeName, recover, storeCar } from './journal.js';
import { log, sleep } from './log.js';
import type { Entry } from './manifest.js';
import { decideMetadata } from './rule.js';
import { FIRST_KEY, type Row, type RowSource, type TableName, TABLE_NAMES, normalizeKeys } from './source.js';
import type { StateStore } from './state.js';
import type { Uploader } from './uploader.js';
import { cidToString } from './unixfs.js';

export interface Cursor {
  /** backfill: last primary key done. incremental: last created_at done. Per table. */
  positions: Partial<Record<TableName, string>>;
  /** backfill only: the walk reached the end of the table. */
  done: Partial<Record<TableName, boolean>>;
  /** Number of the next CAR file. */
  seq: number;
  /**
   * incremental only: number of keys done, per open pin request. The hash of
   * the keys shows if a request with the same name is another request.
   */
  requests?: Record<string, { done: number; keysHash: string }>;
}

export const cursorKey = (mode: string) => `cursors/${mode}.json`;

export interface PinResult {
  cars: string[];
  rows: number;
  counts: Record<string, number>;
}

export interface PinDeps {
  config: Config;
  source: RowSource;
  state: StateStore;
  uploader: Uploader;
  /** Folder for the CAR file under construction. */
  workDir?: string;
  now?: () => Date;
}

/**
 * Limits the read rate on the database. Time without reads (an upload, for
 * example) does not allow faster reads later.
 */
export class RateLimiter {
  private next = 0;

  constructor(
    private bytesPerSecond: number,
    private now: () => number = Date.now,
    private pause: (ms: number) => Promise<unknown> = sleep,
  ) {}

  /** Call after a read, with the bytes that it gave. */
  used(bytes: number): void {
    if (this.bytesPerSecond > 0) this.next = Math.max(this.next, this.now()) + (bytes / this.bytesPerSecond) * 1000;
  }

  /** Call before a read. */
  async wait(): Promise<void> {
    const ms = this.next - this.now();
    if (ms > 0) await this.pause(ms);
  }
}

function tablesOf(config: Config): TableName[] {
  return config.tables.map((name) => {
    if (!(TABLE_NAMES as readonly string[]).includes(name)) throw new Error(`Unknown table ${name}`);
    return name as TableName;
  });
}

export async function pin(deps: PinDeps): Promise<PinResult> {
  const { config, source, state, uploader } = deps;
  const mode = config.mode;
  if (mode !== 'incremental' && mode !== 'backfill') throw new Error(`pin() cannot run mode ${mode}`);
  const tables = tablesOf(config);
  const key = cursorKey(mode);
  const carPath = join(deps.workDir ?? tmpdir(), `ipfs-pinner-${process.pid}.car`);

  // First finish an upload that an earlier run of this mode did not finish.
  // It moves the cursor, so it comes before the cursor read.
  const result: PinResult = { cars: [], rows: 0, counts: {} };
  const { finished: recovered, failed, notRemoved } = await recover(deps, [mode], carPath);
  if (failed.length > 0) throw new Error(`Could not finish the uploads of an earlier run: ${failed.join(', ')}`);
  for (const manifest of recovered) result.cars.push(manifest.name);

  let cursor = await state.read<Cursor>(key);
  if (mode === 'incremental' && !cursor) {
    // First run: start at the present. The backfill covers older rows.
    const start = config.incrementalStart ?? (await source.timeMinus(config.lagMinutes));
    cursor = { positions: Object.fromEntries(tables.map((t) => [t, start])), done: {}, seq: 0 };
    await state.write(key, cursor);
    log.info('Started the incremental cursor', { start });
    if (!config.incrementalStart) return result;
  }
  cursor ??= { positions: {}, done: {}, seq: 0 };

  const until = mode === 'incremental' ? await source.timeMinus(config.lagMinutes) : '';
  const deadline = config.maxRunMinutes > 0 ? Date.now() + config.maxRunMinutes * 60_000 : Infinity;
  const limiter = new RateLimiter(config.maxBytesPerSecond);

  // Positions after the rows that are in the current CAR file. They become
  // the cursor when that CAR file is uploaded.
  const positions = { ...cursor.positions };
  const done = { ...cursor.done };
  const requests = mode === 'incremental' ? (await state.list('pin/requests/')).filter((k) => k.endsWith('.json')) : [];
  const earlier = cursor.requests ?? {};
  const progress: NonNullable<Cursor['requests']> = {};
  for (const requestKey of requests) if (earlier[requestKey]) progress[requestKey] = earlier[requestKey];
  let car: CarBuilder | undefined;
  let entries: Entry[] = [];
  let counts: Record<string, number> = {};
  const count = (name: string) => {
    counts[name] = (counts[name] ?? 0) + 1;
    result.counts[name] = (result.counts[name] ?? 0) + 1;
  };

  const saveCursor = async () => {
    cursor = { positions: { ...positions }, done: { ...done }, seq: cursor!.seq, requests: { ...progress } };
    await state.write(key, cursor);
  };

  const flush = async () => {
    if (!car) {
      // Only skipped rows (or none): still move the cursor past them.
      await saveCursor();
      return;
    }
    const finished = car.finish();
    car = undefined;
    const { name, seq } = await freeName(state, mode, cursor!.seq);
    const next: Cursor = { positions: { ...positions }, done: { ...done }, seq: seq + 1, requests: { ...progress } };
    const manifest = await storeCar(deps, finished, entries, { name, mode, counts }, { key, value: next });
    cursor = next;
    log.info('Stored a CAR file', {
      name,
      root: manifest.root,
      pieceCid: manifest.pieceCid,
      providers: manifest.copies.map((c) => c.providerId),
      files: manifest.files,
      rows: manifest.rows,
      bytes: manifest.carBytes,
      counts,
    });
    result.cars.push(name);
    entries = [];
    counts = {};
  };
  const flushIfFull = async () => {
    if (car && (car.files >= config.carMaxFiles || car.contentBytes >= config.carMaxBytes)) await flush();
  };

  const add = (row: Row) => {
    limiter.used(row.content.length);
    result.rows++;
    if (row.table === 'compiled_contracts_metadata') {
      const decision = decideMetadata(row.content.toString('utf8'));
      if (!decision.pin) {
        count(`skipped:${decision.reason}`);
        return;
      }
    }
    count(row.table);
    car ??= new CarBuilder(carPath);
    const cid = car.addFile(row.content);
    entries.push({ table: row.table, key: row.key, cid: cidToString(cid), bytes: row.content.length });
  };

  let stopped = false;
  const timeIsUp = () => {
    if (Date.now() >= deadline) stopped = true;
    return stopped;
  };

  // Rows that changed without a new created_at (the metadata repair script,
  // the replace-metadata endpoint): requests in pin/requests/ name them. The
  // cursor keeps how many keys of a request are done, so a long request
  // continues in the next run.
  const finishedRequests: string[] = [];
  for (const requestKey of requests) {
    const request = await state.read<{ table: TableName; keys: string[] }>(requestKey);
    if (!request || !tables.includes(request.table) || !Array.isArray(request.keys)) {
      throw new Error(`Pin request ${requestKey} is not valid`);
    }
    const keys = normalizeKeys(request.table, request.keys);
    const keysHash = createHash('sha256').update(JSON.stringify([request.table, keys])).digest('hex');
    const before = earlier[requestKey];
    let offset = before?.keysHash === keysHash ? before.done : 0;
    progress[requestKey] = { done: offset, keysHash };
    while (offset < keys.length && !timeIsUp()) {
      const batch = keys.slice(offset, offset + config.batchRows);
      await limiter.wait();
      const rows = await source.readByKeys(request.table, batch);
      if (rows.length < batch.length) {
        const found = new Set(rows.map((r) => r.key));
        log.warn('Rows of a pin request do not exist', { request: requestKey, keys: batch.filter((k) => !found.has(k)) });
      }
      for (const row of rows) add(row);
      offset += batch.length;
      progress[requestKey] = { done: offset, keysHash };
      await flushIfFull();
    }
    if (offset >= keys.length) finishedRequests.push(requestKey);
  }

  for (const table of tables) {
    if (done[table]) continue;
    let position = positions[table] ?? FIRST_KEY[table];
    while (true) {
      if (timeIsUp()) break;
      await limiter.wait();
      const rows =
        mode === 'backfill'
          ? await source.readByKey(table, position, config.batchRows)
          : await source.readByCreatedAt(table, position, until, config.batchRows);
      if (rows.length === 0) {
        if (mode === 'backfill') done[table] = true;
        break;
      }
      for (const row of rows) add(row);
      const last = rows[rows.length - 1];
      position = mode === 'backfill' ? last.key : last.createdAt;
      positions[table] = position;

      await flushIfFull();
    }
    if (stopped) break;
  }
  await flush();
  for (const requestKey of finishedRequests) {
    await state.move(requestKey, requestKey.replace('pin/requests/', 'pin/done/'));
    delete progress[requestKey];
  }
  if (finishedRequests.length > 0) await saveCursor();

  log.info('Run finished', { mode, rows: result.rows, cars: result.cars.length, counts: result.counts, stopped });
  // Only now: a provider that does not remove an old piece must not stop the
  // work on new rows. But the run must fail, so that somebody looks at it.
  if (notRemoved.length > 0) {
    throw new Error(`The new rows are done, but the pieces of unfinished uploads are not removed: ${notRemoved.join(', ')}`);
  }
  return result;
}
