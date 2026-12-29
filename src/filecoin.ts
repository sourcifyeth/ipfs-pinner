// Filecoin Pin upload: each CAR file becomes one piece, stored by each
// provider in PROVIDER_IDS (two providers in production). The providers
// prove on-chain every day that they still hold the piece, and announce every
// CID in it to IPNI (the index that IPFS clients ask "who has this CID?").
//
// Two ways to sign:
// - PRIVATE_KEY: the wallet key itself. For tests.
// - WALLET_ADDRESS + SESSION_KEY: a session key that the wallet owner allowed
//   to create data sets, add pieces and schedule piece removals, for a time.
//   It cannot move funds. For production.

import type { FinishedCar } from './car.js';
import { type FilecoinApi, type FilecoinSettings, KEPT_STATUSES, connectSynapse, filecoinApi } from './filecoin-api.js';
import { log, sleep } from './log.js';
import type { PieceCopy, Uploader } from './uploader.js';

const RETRIES = 3;
/** Reads of the piece list after a removal, 30 seconds apart. */
const REMOVAL_CHECKS = 10;

export class FilecoinUploader implements Uploader {
  constructor(
    private api: FilecoinApi,
    private providerIds: string[],
    private pause: (ms: number) => Promise<unknown> = sleep,
  ) {}

  static async create(settings: FilecoinSettings): Promise<FilecoinUploader> {
    if (settings.providerIds.length === 0) throw new Error('Set PROVIDER_IDS, for example "4,9"');
    const synapse = await connectSynapse(settings);
    return new FilecoinUploader(filecoinApi(synapse, !process.env.SESSION_KEY), settings.providerIds.map(String));
  }

  async pieceCid(car: FinishedCar): Promise<string> {
    return await this.api.pieceCid(car.path);
  }

  private missing(copies: PieceCopy[]): string[] {
    return this.providerIds.filter((id) => !copies.some((c) => c.providerId === id));
  }

  /**
   * One active copy per configured provider. Copies can exist without a
   * manifest: a run can stop, or time out, after the provider added the piece.
   */
  async findCopies(pieceCid: string): Promise<{ copies: PieceCopy[]; missing: string[] }> {
    const copies: PieceCopy[] = [];
    for (const { id, providerId, open, retrievalUrl } of await this.api.ourDataSets()) {
      if (!open || !providerId || !this.missing(copies).includes(providerId)) continue;
      const piece = (await this.api.dataSet(id))?.pieces.find((p) => p.cid === pieceCid && p.status === 'ACTIVE');
      if (!piece) continue;
      copies.push({ providerId, dataSetId: String(id), pieceId: String(piece.id), retrievalUrl: retrievalUrl(pieceCid) });
    }
    return { copies, missing: this.missing(copies) };
  }

  async upload(car: FinishedCar, name: string, pieceCid: string): Promise<PieceCopy[]> {
    const { copies } = await this.findCopies(pieceCid);
    const addCopies = (more: PieceCopy[]) => {
      for (const copy of more) if (this.missing(copies).includes(copy.providerId)) copies.push(copy);
    };
    if (copies.length > 0) {
      log.info('Piece is already stored at some providers', {
        name,
        pieceCid,
        providers: copies.map((c) => c.providerId),
        missing: this.missing(copies),
      });
    }
    if (this.missing(copies).length > 0) await this.api.ready(car.bytes);

    for (let attempt = 1; attempt <= RETRIES && this.missing(copies).length > 0; attempt++) {
      try {
        const result = await this.api.add(car, name, this.missing(copies));
        if (result.pieceCid !== pieceCid) {
          throw new Error(`Piece CID ${result.pieceCid} differs from the computed ${pieceCid}`);
        }
        addCopies(result.copies);
        for (const failed of result.failed) log.warn('A provider did not store the piece', { name, ...failed });
        if (!result.ipniValidated) log.warn('IPNI did not confirm the CIDs yet', { name, pieceCid });
      } catch (error) {
        log.warn('Upload attempt failed', { name, attempt, error: String(error) });
      }
      if (this.missing(copies).length === 0) break;
      // A provider can add the piece although the attempt failed (a timeout,
      // for example), and its transaction needs time to land. So wait, and
      // then look on-chain before the next attempt. If this look fails too,
      // the run stops: a blind retry could pay twice.
      await this.pause(30_000 * (attempt + 1));
      addCopies((await this.findCopies(pieceCid)).copies);
    }
    const missing = this.missing(copies);
    if (missing.length > 0) {
      throw new Error(`Upload of ${name}: no copy at providers ${missing.join(', ')} after ${RETRIES} attempts`);
    }
    return copies;
  }

  /**
   * The IDs of a piece that a data set still keeps on-chain and that are not
   * scheduled for removal. Empty when the data set itself is gone.
   */
  private async keptPieceIds(dataSetId: bigint, pieceCid: string): Promise<bigint[]> {
    const dataSet = await this.api.dataSet(dataSetId);
    if (!dataSet) {
      log.warn('The data set is gone, and its pieces with it', { dataSetId });
      return [];
    }
    return dataSet.pieces.filter((p) => p.cid === pieceCid && KEPT_STATUSES.includes(p.status)).map((p) => p.id);
  }

  async removePiece(pieceCid: string, copies: PieceCopy[]): Promise<string[]> {
    // Look in all our data sets, not only in the listed copies: the
    // configured providers can change, and a data set can hold a piece twice.
    const dataSetIds = new Set(copies.map((c) => c.dataSetId));
    for (const dataSet of await this.api.ourDataSets()) dataSetIds.add(String(dataSet.id));

    // A provider that does not answer must not keep the copies at the others.
    const transactions: string[] = [];
    const errors: string[] = [];
    for (const id of dataSetIds) {
      try {
        const transaction = await this.removeFrom(BigInt(id), pieceCid);
        if (transaction) transactions.push(transaction);
      } catch (error) {
        log.error('Could not remove the piece from a data set', { dataSetId: id, pieceCid, error: String(error) });
        errors.push(`data set ${id}: ${String(error)}`);
      }
    }
    if (errors.length > 0) throw new Error(`Piece ${pieceCid} is not removed everywhere: ${errors.join('; ')}`);
    if (transactions.length === 0) log.info('No copy of the piece is left to remove', { pieceCid });
    return transactions;
  }

  private async removeFrom(dataSetId: bigint, pieceCid: string): Promise<string | undefined> {
    const pieceIds = await this.keptPieceIds(dataSetId, pieceCid);
    if (pieceIds.length === 0) return undefined;
    const { transaction, success } = await this.api.remove(dataSetId, pieceIds);
    if (!success) throw new Error(`the removal failed on-chain (transaction ${transaction})`);
    // Trust the chain, not the transaction: read the piece again.
    for (let check = 1; (await this.keptPieceIds(dataSetId, pieceCid)).length > 0; check++) {
      if (check >= REMOVAL_CHECKS) throw new Error(`still active after the removal (transaction ${transaction})`);
      await this.pause(30_000);
    }
    log.info('Scheduled the piece removal', { dataSetId, pieceCid, pieceIds, transaction });
    return transaction;
  }
}
