// Small documents that the job keeps between runs: the cursors, one manifest
// per CAR file, the pending records, the locks, and the unpin requests.
// In Cloud Run they live in a GCS bucket. For local runs they live in a folder.

import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { Storage } from '@google-cloud/storage';

export interface StateStore {
  read<T>(key: string): Promise<T | undefined>;
  write(key: string, value: unknown): Promise<void>;
  readBytes(key: string): Promise<Buffer | undefined>;
  writeBytes(key: string, value: Buffer): Promise<void>;
  /** Keys that start with the prefix, in text order. */
  list(prefix: string): Promise<string[]>;
  move(from: string, to: string): Promise<void>;
  /** Deletes a document. No error if it does not exist. */
  remove(key: string): Promise<void>;
  /** A document with its version, for writeIf. */
  readVersion<T>(key: string): Promise<{ value: T; version: string } | undefined>;
  /**
   * Writes only if the document still has this version (null: only if it does
   * not exist). Returns false, and writes nothing, if another run was faster.
   */
  writeIf(key: string, value: unknown, version: string | null): Promise<boolean>;
}

const json = (value: unknown) =>
  Buffer.from(
    JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v), 2),
  );

export class DirStateStore implements StateStore {
  constructor(private dir: string) {}

  async read<T>(key: string): Promise<T | undefined> {
    const data = await this.readBytes(key);
    return data === undefined ? undefined : (JSON.parse(data.toString('utf8')) as T);
  }

  async write(key: string, value: unknown): Promise<void> {
    await this.writeBytes(key, json(value));
  }

  async readBytes(key: string): Promise<Buffer | undefined> {
    try {
      return await readFile(join(this.dir, key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async writeBytes(key: string, value: Buffer): Promise<void> {
    const path = join(this.dir, key);
    await mkdir(dirname(path), { recursive: true });
    // Write and rename, so a crash never leaves half a document.
    await writeFile(`${path}.tmp`, value);
    await rename(`${path}.tmp`, path);
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (!entry.name.endsWith('.tmp')) out.push(relative(this.dir, path));
      }
    };
    await walk(this.dir);
    return out.filter((key) => key.startsWith(prefix)).sort();
  }

  async move(from: string, to: string): Promise<void> {
    await mkdir(dirname(join(this.dir, to)), { recursive: true });
    await rename(join(this.dir, from), join(this.dir, to));
  }

  async remove(key: string): Promise<void> {
    await rm(join(this.dir, key), { force: true });
  }

  // The version of a local document is its text. The check and the write are
  // two steps, so this store is for tests and for one local run at a time.
  async readVersion<T>(key: string): Promise<{ value: T; version: string } | undefined> {
    const data = await this.readBytes(key);
    if (data === undefined) return undefined;
    const version = data.toString('utf8');
    return { value: JSON.parse(version) as T, version };
  }

  async writeIf(key: string, value: unknown, version: string | null): Promise<boolean> {
    const current = await this.readBytes(key);
    if ((current?.toString('utf8') ?? null) !== version) return false;
    await this.write(key, value);
    return true;
  }
}

export class GcsStateStore implements StateStore {
  private bucket;

  constructor(bucket: string) {
    this.bucket = new Storage().bucket(bucket);
  }

  async read<T>(key: string): Promise<T | undefined> {
    const data = await this.readBytes(key);
    return data === undefined ? undefined : (JSON.parse(data.toString('utf8')) as T);
  }

  async write(key: string, value: unknown): Promise<void> {
    await this.bucket.file(key).save(json(value), { contentType: 'application/json' });
  }

  async readBytes(key: string): Promise<Buffer | undefined> {
    try {
      const [data] = await this.bucket.file(key).download();
      return data;
    } catch (error) {
      if ((error as { code?: number }).code === 404) return undefined;
      throw error;
    }
  }

  async writeBytes(key: string, value: Buffer): Promise<void> {
    await this.bucket.file(key).save(value);
  }

  async list(prefix: string): Promise<string[]> {
    const [files] = await this.bucket.getFiles({ prefix });
    return files.map((file) => file.name).sort();
  }

  async move(from: string, to: string): Promise<void> {
    await this.bucket.file(from).move(to);
  }

  async remove(key: string): Promise<void> {
    await this.bucket.file(key).delete({ ignoreNotFound: true });
  }

  // The version is the object generation of GCS. GCS itself checks it.
  async readVersion<T>(key: string): Promise<{ value: T; version: string } | undefined> {
    for (let attempt = 1; ; attempt++) {
      let version: string | undefined;
      try {
        const [metadata] = await this.bucket.file(key).getMetadata();
        version = String(metadata.generation);
        const [data] = await this.bucket.file(key, { generation: version }).download();
        return { value: JSON.parse(data.toString('utf8')) as T, version };
      } catch (error) {
        if ((error as { code?: number }).code !== 404) throw error;
        if (version === undefined) return undefined;
        // A write between the two requests deleted this version. Read the new one.
        if (attempt >= 5) throw error;
      }
    }
  }

  async writeIf(key: string, value: unknown, version: string | null): Promise<boolean> {
    try {
      await this.bucket.file(key).save(json(value), {
        contentType: 'application/json',
        resumable: false,
        preconditionOpts: { ifGenerationMatch: version ?? 0 },
      });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 412) return false;
      throw error;
    }
  }
}
