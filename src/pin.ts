// The incremental and backfill modes. One run reads rows from both tables,
// packs them into one CAR file, uploads it, writes its manifest, and then
// moves the cursor.
//
// The cursor moves only after a successful upload. If a run stops between
// the upload and the cursor write, the next run uploads the same rows again.
// That costs a little storage, but loses nothing: equal content gives equal
// CIDs.
//
// A long run (the backfill) flushes a CAR file when it reaches CAR_MAX_FILES
// or CAR_MAX_BYTES, and continues with a new one.

import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CarBuilder } from './car.js';
import type { Config } from './config.js';
import { log, sleep } from './log.js';
import { type Entry, writeManifest } from './manifest.js';
import { decideMetadata } from './rule.js';
import { FIRST_KEY, type Row, type RowSource, type TableName, TABLE_NAMES } from './source.js';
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
  const now = deps.now ?? (() => new Date());
  const tables = tablesOf(config);
  const key = cursorKey(mode);
  const result: PinResult = { cars: [], rows: 0, counts: {} };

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
  const started = Date.now();
  let bytesRead = 0;

  // Positions after the rows that are in the current CAR file. They become
  // the cursor when that CAR file is uploaded.
  const positions = { ...cursor.positions };
  const done = { ...cursor.done };
  let car: CarBuilder | undefined;
  let entries: Entry[] = [];
  let counts: Record<string, number> = {};
  const count = (name: string) => {
    counts[name] = (counts[name] ?? 0) + 1;
    result.counts[name] = (result.counts[name] ?? 0) + 1;
  };

  const saveCursor = async () => {
    cursor = { positions: { ...positions }, done: { ...done }, seq: cursor!.seq };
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
    const name = `${mode}-${String(cursor!.seq).padStart(7, '0')}`;
    const upload = await uploader.upload(finished, `${name}.car`);
    await writeManifest(
      state,
      {
        name,
        mode,
        createdAt: now().toISOString(),
        root: cidToString(finished.root),
        files: finished.files,
        rows: entries.length,
        carBytes: finished.bytes,
        pieceCid: upload.pieceCid,
        copies: upload.copies,
        counts,
      },
      entries,
    );
    cursor = { positions: { ...positions }, done: { ...done }, seq: cursor!.seq + 1 };
    await state.write(key, cursor);
    await rm(finished.path, { force: true });
    log.info('Uploaded a CAR file', {
      name,
      root: cidToString(finished.root),
      pieceCid: upload.pieceCid,
      providers: upload.copies.map((c) => c.providerId),
      files: finished.files,
      rows: entries.length,
      bytes: finished.bytes,
      counts,
    });
    result.cars.push(name);
    entries = [];
    counts = {};
  };

  const add = (row: Row) => {
    bytesRead += row.content.length;
    result.rows++;
    if (row.table === 'compiled_contracts_metadata') {
      const decision = decideMetadata(row.content.toString('utf8'));
      if (!decision.pin) {
        count(`skipped:${decision.reason}`);
        return;
      }
    }
    count(row.table);
    car ??= new CarBuilder(join(deps.workDir ?? tmpdir(), `ipfs-pinner-${process.pid}.car`));
    const cid = car.addFile(row.content);
    entries.push({ table: row.table, key: row.key, cid: cidToString(cid), bytes: row.content.length });
  };

  // Rows that changed without a new created_at (the metadata repair script,
  // the replace-metadata endpoint): requests in pin/requests/ name them.
  const requests = mode === 'incremental' ? (await state.list('pin/requests/')).filter((k) => k.endsWith('.json')) : [];
  for (const requestKey of requests) {
    const request = await state.read<{ table: TableName; keys: string[] }>(requestKey);
    if (!request || !tables.includes(request.table) || !Array.isArray(request.keys)) {
      throw new Error(`Pin request ${requestKey} is not valid`);
    }
    for (let i = 0; i < request.keys.length; i += config.batchRows) {
      for (const row of await source.readByKeys(request.table, request.keys.slice(i, i + config.batchRows))) add(row);
    }
  }

  let stopped = false;
  for (const table of tables) {
    if (done[table]) continue;
    let position = positions[table] ?? FIRST_KEY[table];
    while (true) {
      if (Date.now() >= deadline) {
        stopped = true;
        break;
      }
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

      if (car && (car.files >= config.carMaxFiles || car.contentBytes >= config.carMaxBytes)) {
        await flush();
      }
      if (config.maxBytesPerSecond > 0) {
        const earliest = started + (bytesRead / config.maxBytesPerSecond) * 1000;
        if (earliest > Date.now()) await sleep(earliest - Date.now());
      }
    }
    if (stopped) break;
  }
  await flush();
  for (const requestKey of requests) await state.move(requestKey, requestKey.replace('pin/requests/', 'pin/done/'));

  log.info('Run finished', { mode, rows: result.rows, cars: result.cars.length, counts: result.counts, stopped });
  return result;
}
