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

export interface UploadResult {
  pieceCid: string;
  copies: PieceCopy[];
}

export interface Uploader {
  /**
   * Stores the CAR file at every configured provider. Throws if a copy is
   * missing after the retries, so the caller does not move its cursor.
   */
  upload(car: FinishedCar, name: string): Promise<UploadResult>;
  /** Schedules the removal of the piece at each copy. Returns transaction hashes. */
  removePiece(pieceCid: string, copies: PieceCopy[]): Promise<string[]>;
}

/**
 * Fake uploader for tests and dry runs: one folder per provider. The
 * "piece CID" is the sha256 of the CAR file.
 */
export class DirUploader implements Uploader {
  uploads = 0;
  /** Set by a test to make the next uploads fail. */
  failNext = 0;

  constructor(
    private dir: string,
    private providerIds: string[] = ['1', '2'],
  ) {}

  async upload(car: FinishedCar, name: string): Promise<UploadResult> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error(`Fake upload of ${name} failed`);
    }
    const pieceCid = 'fake-' + createHash('sha256').update(await readFile(car.path)).digest('hex').slice(0, 32);
    const copies: PieceCopy[] = [];
    let added = false;
    for (const providerId of this.providerIds) {
      const dir = join(this.dir, `provider-${providerId}`);
      const path = join(dir, `${pieceCid}.car`);
      // Like the Filecoin uploader: a piece that a provider has already is
      // not stored again.
      if (!(await this.pieces(providerId)).includes(pieceCid)) {
        await mkdir(dir, { recursive: true });
        await copyFile(car.path, path);
        added = true;
      }
      copies.push({
        providerId,
        dataSetId: `ds-${providerId}`,
        pieceId: pieceCid,
        retrievalUrl: `http://provider-${providerId}.test/piece/${pieceCid}`,
      });
    }
    if (added) this.uploads++;
    return { pieceCid, copies };
  }

  async removePiece(pieceCid: string, copies: PieceCopy[]): Promise<string[]> {
    const out: string[] = [];
    for (const copy of copies) {
      await rm(join(this.dir, `provider-${copy.providerId}`, `${pieceCid}.car`));
      out.push(`fake-tx-${copy.providerId}-${pieceCid}`);
    }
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
