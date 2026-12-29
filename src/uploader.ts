// Where a finished CAR file goes. One small interface, so the pin, unpin and
// monitor code does not depend on Filecoin, and the tests can use a fake.

import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { FinishedCar } from './car.js';

/** One copy of a piece at one storage provider. */
export interface PieceCopy {
  providerId: string;
  dataSetId: string;
  pieceId: string;
  /** URL of the piece at the provider. Its host also serves /ipfs/<cid>. */
  retrievalUrl: string;
}

export interface Uploader {
  /** The piece CID that this CAR file gets. Nothing is uploaded. */
  pieceCid(car: FinishedCar): Promise<string>;
  /** Copies of a piece at the configured providers, and the providers without one. */
  findCopies(pieceCid: string): Promise<{ copies: PieceCopy[]; missing: string[] }>;
  /**
   * Stores the CAR file at every configured provider that does not have it.
   * Throws if a copy is missing after the retries.
   */
  upload(car: FinishedCar, name: string, pieceCid: string): Promise<PieceCopy[]>;
  /**
   * Schedules the removal of every copy of the piece, also of copies that
   * the list does not name. Throws unless each copy is gone or scheduled for
   * removal at the end. Returns transaction hashes.
   */
  removePiece(pieceCid: string, copies: PieceCopy[]): Promise<string[]>;
}

/**
 * Fake uploader for tests and dry runs: one folder per provider. The
 * "piece CID" is the sha256 of the CAR file.
 */
export class DirUploader implements Uploader {
  /** Count of copies written. */
  stored = 0;
  /** Providers that do not accept uploads. Set by a test. */
  down = new Set<string>();
  /** Providers that do not accept removals. Set by a test. */
  stuck = new Set<string>();

  constructor(
    private dir: string,
    private providerIds: string[] = ['1', '2'],
  ) {}

  async pieceCid(car: FinishedCar): Promise<string> {
    return 'fake-' + createHash('sha256').update(await readFile(car.path)).digest('hex').slice(0, 32);
  }

  async findCopies(pieceCid: string): Promise<{ copies: PieceCopy[]; missing: string[] }> {
    const copies: PieceCopy[] = [];
    const missing: string[] = [];
    for (const providerId of this.providerIds) {
      if (!(await this.pieces(providerId)).includes(pieceCid)) {
        missing.push(providerId);
        continue;
      }
      copies.push({
        providerId,
        dataSetId: `ds-${providerId}`,
        pieceId: pieceCid,
        retrievalUrl: `http://provider-${providerId}.test/piece/${pieceCid}`,
      });
    }
    return { copies, missing };
  }

  async upload(car: FinishedCar, name: string, pieceCid: string): Promise<PieceCopy[]> {
    const { missing } = await this.findCopies(pieceCid);
    for (const providerId of missing.filter((id) => !this.down.has(id))) {
      const dir = join(this.dir, `provider-${providerId}`);
      await mkdir(dir, { recursive: true });
      await copyFile(car.path, join(dir, `${pieceCid}.car`));
      this.stored++;
    }
    const after = await this.findCopies(pieceCid);
    if (after.missing.length > 0) throw new Error(`Upload of ${name}: no copy at providers ${after.missing.join(', ')}`);
    return after.copies;
  }

  async removePiece(pieceCid: string): Promise<string[]> {
    const out: string[] = [];
    const { copies } = await this.findCopies(pieceCid);
    for (const { providerId } of copies.filter((c) => !this.stuck.has(c.providerId))) {
      await rm(join(this.dir, `provider-${providerId}`, `${pieceCid}.car`));
      out.push(`fake-tx-${providerId}-${pieceCid}`);
    }
    if (out.length < copies.length) throw new Error(`Piece ${pieceCid} is not removed everywhere`);
    return out;
  }

  /** Piece CIDs that a provider keeps. */
  async pieces(providerId: string): Promise<string[]> {
    try {
      const files = await readdir(join(this.dir, `provider-${providerId}`));
      return files.map((f) => f.replace(/\.car$/, '')).sort();
    } catch {
      return [];
    }
  }
}
