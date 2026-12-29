// Reads the two tables of the Sourcify database. Read-only.
//
// Read modes:
// - backfill: walks a table in primary key order. The primary key index
//   gives this order at no cost.
// - incremental: reads rows by created_at after a cursor.
// - by key: reads given rows again, to rebuild a CAR file without some rows.
//
// Backfill must not use created_at: 5.6 million rows of
// compiled_contracts_metadata share one created_at value (the default that
// the "add created_at" migration gave to all existing rows), and the index
// on created_at cannot order rows inside that group.

import { createHash } from 'node:crypto';
import pg from 'pg';
import { log, sleep } from './log.js';

export const TABLE_NAMES = ['sources', 'compiled_contracts_metadata'] as const;
export type TableName = (typeof TABLE_NAMES)[number];

export interface Row {
  table: TableName;
  /** Primary key as text: hex of source_hash, or the compilation_id UUID. */
  key: string;
  content: Buffer;
  /** created_at as Postgres text, with full microsecond precision. */
  createdAt: string;
}

/** Where rows come from. Postgres in production, memory in tests. */
export interface RowSource {
  /** Next rows in primary key order, after the given key. */
  readByKey(table: TableName, afterKey: string, limit: number): Promise<Row[]>;
  /**
   * Next rows with `after < created_at <= until`, in created_at order.
   * When the limit cuts a group of rows with an equal created_at, the rest
   * of that group is read too, so the caller can move the cursor to the last
   * created_at without a lost row.
   */
  readByCreatedAt(table: TableName, after: string, until: string, limit: number): Promise<Row[]>;
  /** The rows that exist for the given keys. Missing keys are left out. */
  readByKeys(table: TableName, keys: string[]): Promise<Row[]>;
  /** The database clock minus a lag. */
  timeMinus(minutes: number): Promise<string>;
  close(): Promise<void>;
}

/** Key before every real key, for the start of a backfill. */
export const FIRST_KEY: Record<TableName, string> = {
  sources: '',
  compiled_contracts_metadata: '00000000-0000-0000-0000-000000000000',
};

const KEY_FORMAT: Record<TableName, RegExp> = {
  sources: /^[0-9a-f]{64}$/,
  compiled_contracts_metadata: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
};

/**
 * The keys of a request file in the form of Row.key: lowercase, and without
 * "0x" or "\\x" before a hash. A key in another form would match no row and no
 * manifest entry. Throws on a key that cannot be a key of the table.
 */
export function normalizeKeys(table: TableName, keys: unknown[]): string[] {
  const out = keys.map((key) => {
    const text = String(key).trim().toLowerCase().replace(/^(0x|\\x)/, '');
    if (!KEY_FORMAT[table].test(text)) throw new Error(`"${String(key)}" is not a key of the table ${table}`);
    return text;
  });
  return [...new Set(out)];
}

/** Errors that a new connection can solve: a lost connection, or a database that restarts. */
function isConnectionError(error: unknown): boolean {
  const { code, message } = error as { code?: string; message?: string };
  if (code && /^(08|57P0)/.test(code)) return true;
  if (code && ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENOENT'].includes(code)) return true;
  return /connection terminated|not queryable|connection ended/i.test(message ?? '');
}

interface TableDef {
  keySelect: string;
  keyColumn: string;
  keyParam: string;
  keysParam: string;
  contentSelect: string;
  /** Throws when a row does not hold the bytes that its key promises. */
  check?: (row: Row) => void;
}

/** source_hash is sha256(content). An equal hash proves that the bytes are unchanged. */
export function checkSourceRow(row: Row): void {
  const hash = createHash('sha256').update(row.content).digest('hex');
  if (hash !== row.key) {
    throw new Error(`sources row ${row.key}: content hashes to ${hash}`);
  }
}

const TABLES: Record<TableName, TableDef> = {
  sources: {
    keySelect: "encode(source_hash, 'hex')",
    keyColumn: 'source_hash',
    keyParam: "decode($1, 'hex')",
    keysParam: "ANY(ARRAY(SELECT decode(k, 'hex') FROM unnest($1::text[]) AS k))",
    contentSelect: 'content',
    check: checkSourceRow,
  },
  compiled_contracts_metadata: {
    keySelect: 'compilation_id::text',
    keyColumn: 'compilation_id',
    keyParam: '$1::uuid',
    keysParam: 'ANY($1::uuid[])',
    // The column type is json, which keeps the exact text. The cast to text
    // stops the driver from parsing it, because a parse and a new
    // serialization change the bytes and so the IPFS hash.
    contentSelect: 'metadata::text',
  },
};

const QUERY_TRIES = 5;

/** Connection settings come from the standard PG* environment variables. */
const newClient = () => new pg.Client({ application_name: 'ipfs-pinner', statement_timeout: 60_000 });

export class PgSource implements RowSource {
  private client?: pg.Client;
  private pause: (ms: number) => Promise<unknown> = sleep;

  private constructor(private create: () => pg.Client) {}

  /** The arguments are for tests. */
  static async connect(create = newClient, options: { pause?: (ms: number) => Promise<unknown> } = {}): Promise<PgSource> {
    const source = new PgSource(create);
    source.pause = options.pause ?? sleep;
    await source.connected();
    return source;
  }

  private async connected(): Promise<pg.Client> {
    if (this.client) return this.client;
    const client = this.create();
    // An upload takes minutes. If the connection ends in that time (a restart
    // of the database, for example), pg emits "error". Without a handler, that
    // would end the process. The next query connects again.
    client.on('error', (error) => {
      log.warn('Lost the database connection', { error: String(error) });
      if (this.client === client) this.client = undefined;
    });
    await client.connect();
    await client.query('SET default_transaction_read_only = on');
    this.client = client;
    return client;
  }

  /** Runs a query. After a lost connection it connects and asks again; every query only reads. */
  private async query(text: string, values: unknown[]): Promise<pg.QueryResult> {
    for (let attempt = 1; ; attempt++) {
      let client: pg.Client | undefined;
      try {
        client = await this.connected();
        return await client.query(text, values);
      } catch (error) {
        if (attempt >= QUERY_TRIES || !isConnectionError(error)) throw error;
        log.warn('Database query failed, trying again', { attempt, error: String(error) });
        if (client) {
          if (this.client === client) this.client = undefined;
          await client.end().catch(() => {});
        }
        await this.pause(2000 * 2 ** attempt);
      }
    }
  }

  private select(table: TableName): string {
    const def = TABLES[table];
    return `SELECT ${def.keySelect} AS key, ${def.contentSelect} AS content, created_at::text AS created_at FROM ${table}`;
  }

  private toRows(table: TableName, result: pg.QueryResult): Row[] {
    return result.rows.map((r) => {
      const row: Row = {
        table,
        key: r.key,
        content: Buffer.isBuffer(r.content) ? r.content : Buffer.from(r.content, 'utf8'),
        createdAt: r.created_at,
      };
      TABLES[table].check?.(row);
      return row;
    });
  }

  async readByKey(table: TableName, afterKey: string, limit: number): Promise<Row[]> {
    const def = TABLES[table];
    const result = await this.query(
      `${this.select(table)} WHERE ${def.keyColumn} > ${def.keyParam} ORDER BY ${def.keyColumn} LIMIT $2`,
      [afterKey, limit],
    );
    return this.toRows(table, result);
  }

  async readByCreatedAt(table: TableName, after: string, until: string, limit: number): Promise<Row[]> {
    const result = await this.query(
      `${this.select(table)} WHERE created_at > $1::timestamptz AND created_at <= $2::timestamptz ORDER BY created_at LIMIT $3`,
      [after, until, limit],
    );
    const rows = this.toRows(table, result);
    if (rows.length < limit) return rows;
    const last = rows[rows.length - 1].createdAt;
    const group = await this.query(`${this.select(table)} WHERE created_at = $1::timestamptz`, [last]);
    const seen = new Set(rows.map((r) => r.key));
    for (const row of this.toRows(table, group)) {
      if (!seen.has(row.key)) rows.push(row);
    }
    return rows;
  }

  async readByKeys(table: TableName, keys: string[]): Promise<Row[]> {
    if (keys.length === 0) return [];
    const def = TABLES[table];
    const result = await this.query(`${this.select(table)} WHERE ${def.keyColumn} = ${def.keysParam}`, [keys]);
    return this.toRows(table, result);
  }

  async timeMinus(minutes: number): Promise<string> {
    const result = await this.query(`SELECT (now() - make_interval(mins => $1))::text AS t`, [minutes]);
    return result.rows[0].t;
  }

  async close(): Promise<void> {
    await this.client?.end();
    this.client = undefined;
  }
}

/**
 * Rows in memory, for tests. created_at values are ISO strings, which sort
 * in time order as text.
 */
export class MemorySource implements RowSource {
  rows: Row[] = [];
  now = new Date('2026-12-01T00:00:00.000Z');
  /** Count of reads, so a test can check that a run reads nothing twice. */
  reads = 0;

  add(table: TableName, key: string, content: string | Buffer, createdAt: string): Row {
    const row: Row = { table, key, content: Buffer.from(content), createdAt };
    this.rows.push(row);
    return row;
  }

  remove(table: TableName, key: string): void {
    this.rows = this.rows.filter((r) => !(r.table === table && r.key === key));
  }

  private of(table: TableName): Row[] {
    return this.rows.filter((r) => r.table === table);
  }

  async readByKey(table: TableName, afterKey: string, limit: number): Promise<Row[]> {
    this.reads++;
    return this.of(table)
      .filter((r) => r.key > afterKey)
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .slice(0, limit);
  }

  async readByCreatedAt(table: TableName, after: string, until: string, limit: number): Promise<Row[]> {
    this.reads++;
    const sorted = this.of(table)
      .filter((r) => r.createdAt > after && r.createdAt <= until)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    const rows = sorted.slice(0, limit);
    if (rows.length < limit) return rows;
    const last = rows[rows.length - 1].createdAt;
    return [...rows, ...sorted.slice(limit).filter((r) => r.createdAt === last)];
  }

  async readByKeys(table: TableName, keys: string[]): Promise<Row[]> {
    this.reads++;
    const wanted = new Set(keys);
    return this.of(table).filter((r) => wanted.has(r.key));
  }

  async timeMinus(minutes: number): Promise<string> {
    return new Date(this.now.getTime() - minutes * 60_000).toISOString();
  }

  async close(): Promise<void> {}
}
