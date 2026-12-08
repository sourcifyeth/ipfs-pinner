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

export class PgSource implements RowSource {
  private constructor(private client: pg.Client) {}

  static async connect(): Promise<PgSource> {
    // Connection settings come from the standard PG* environment variables.
    const client = new pg.Client({ application_name: 'ipfs-pinner', statement_timeout: 60_000 });
    await client.connect();
    await client.query('SET default_transaction_read_only = on');
    return new PgSource(client);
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
    const result = await this.client.query(
      `${this.select(table)} WHERE ${def.keyColumn} > ${def.keyParam} ORDER BY ${def.keyColumn} LIMIT $2`,
      [afterKey, limit],
    );
    return this.toRows(table, result);
  }

  async readByCreatedAt(table: TableName, after: string, until: string, limit: number): Promise<Row[]> {
    const result = await this.client.query(
      `${this.select(table)} WHERE created_at > $1::timestamptz AND created_at <= $2::timestamptz ORDER BY created_at LIMIT $3`,
      [after, until, limit],
    );
    const rows = this.toRows(table, result);
    if (rows.length < limit) return rows;
    const last = rows[rows.length - 1].createdAt;
    const group = await this.client.query(`${this.select(table)} WHERE created_at = $1::timestamptz`, [last]);
    const seen = new Set(rows.map((r) => r.key));
    for (const row of this.toRows(table, group)) {
      if (!seen.has(row.key)) rows.push(row);
    }
    return rows;
  }

  async readByKeys(table: TableName, keys: string[]): Promise<Row[]> {
    if (keys.length === 0) return [];
    const def = TABLES[table];
    const result = await this.client.query(`${this.select(table)} WHERE ${def.keyColumn} = ${def.keysParam}`, [keys]);
    return this.toRows(table, result);
  }

  async timeMinus(minutes: number): Promise<string> {
    const result = await this.client.query(`SELECT (now() - make_interval(mins => $1))::text AS t`, [minutes]);
    return result.rows[0].t;
  }

  async close(): Promise<void> {
    await this.client.end();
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
