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

import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { calculate } from '@filoz/synapse-core/piece';
import { getPdpDataSet } from '@filoz/synapse-core/warm-storage';
import { getDetailedDataSet, listDataSets } from 'filecoin-pin/core/data-set';
import { checkUploadReadiness, executeUpload, getDownloadURL } from 'filecoin-pin/core/upload';
import { calibration, initializeSynapse, mainnet, type SynapseSetupConfig } from 'filecoin-pin/core/synapse';
import { configureTelemetry } from 'filecoin-pin/core/telemetry';
import { readTelemetryConfigFromEnv } from 'filecoin-pin/read-telemetry-config-from-env';
import { CID } from 'multiformats/cid';
import pino from 'pino';
import type { FinishedCar } from './car.js';
import type { Network } from './config.js';
import { log, redact, sleep } from './log.js';
import type { PieceCopy, Uploader } from './uploader.js';

/**
 * Data set metadata. The SDK puts our pieces into the data set at each
 * provider that has this tag, and creates the data set if there is none.
 */
export const DATA_SET_METADATA = { source: process.env.DATA_SET_SOURCE || 'sourcify-ipfs-pinner' };

const RETRIES = 3;
/** Reads of the piece list after a removal, 30 seconds apart. */
const REMOVAL_CHECKS = 10;

/**
 * Statuses of a piece that is still stored and paid. ONCHAIN_ORPHANED: the
 * chain has the piece, but the provider's own list does not.
 */
export const KEPT_STATUSES = ['ACTIVE', 'ONCHAIN_ORPHANED'] as const;

/** A data set that was terminated stays "live" for a time, but takes no pieces and ends soon. */
export const isOpen = (dataSet: { isLive: boolean; pdpEndEpoch?: bigint }) =>
  dataSet.isLive && (dataSet.pdpEndEpoch ?? 0n) === 0n;

export function pinoLogger() {
  // Cloud Logging reads "severity".
  return pino({
    level: process.env.LOG_LEVEL ?? 'info',
    messageKey: 'message',
    formatters: { level: (label) => ({ severity: label.toUpperCase() }) },
    hooks: { streamWrite: redact },
  });
}

export interface FilecoinSettings {
  network: Network;
  providerIds: bigint[];
  rpcUrl?: string;
}

/** Signing settings from the environment. Never logged. */
export function credentials(read: 'write' | 'read-only' = 'write'): SynapseSetupConfig {
  const privateKey = process.env.PRIVATE_KEY;
  const walletAddress = process.env.WALLET_ADDRESS;
  const sessionKey = process.env.SESSION_KEY;
  if (read === 'read-only' && walletAddress) {
    return { walletAddress: walletAddress as `0x${string}`, readOnly: true };
  }
  if (walletAddress && sessionKey) {
    return { walletAddress: walletAddress as `0x${string}`, sessionKey: sessionKey as `0x${string}` };
  }
  if (privateKey) return { privateKey: privateKey as `0x${string}` };
  throw new Error('Set WALLET_ADDRESS and SESSION_KEY, or PRIVATE_KEY');
}

export async function connectSynapse(settings: FilecoinSettings, mode: 'write' | 'read-only' = 'write') {
  // Anonymous upload counts go to the Filecoin Pin team unless
  // FILECOIN_PIN_TELEMETRY_DISABLED=true or DO_NOT_TRACK=1.
  configureTelemetry(readTelemetryConfigFromEnv());
  const base = credentials(mode);
  return initializeSynapse(
    {
      ...base,
      chain: settings.network === 'mainnet' ? mainnet : calibration,
      ...(settings.rpcUrl ? { rpcUrl: settings.rpcUrl } : {}),
      dataSetMetadata: DATA_SET_METADATA,
    } as SynapseSetupConfig,
    pinoLogger(),
  );
}

type Synapse = Awaited<ReturnType<typeof initializeSynapse>>;

function toCopy(copy: { providerId: bigint; dataSetId: bigint; pieceId: bigint; retrievalUrl: string }): PieceCopy {
  return {
    providerId: copy.providerId.toString(),
    dataSetId: copy.dataSetId.toString(),
    pieceId: copy.pieceId.toString(),
    retrievalUrl: copy.retrievalUrl,
  };
}

export class FilecoinUploader implements Uploader {
  private logger = pinoLogger();

  private constructor(
    private synapse: Synapse,
    private settings: FilecoinSettings,
    private privateKeyMode: boolean,
  ) {}

  static async create(settings: FilecoinSettings): Promise<FilecoinUploader> {
    if (settings.providerIds.length === 0) throw new Error('Set PROVIDER_IDS, for example "4,9"');
    const synapse = await connectSynapse(settings);
    return new FilecoinUploader(synapse, settings, !process.env.SESSION_KEY);
  }

  private async ready(size: number): Promise<void> {
    // With the wallet key, this also sets the payment allowances once. A
    // session key cannot do that; the owner does it (deploy/wallet-setup.md).
    const readiness = await checkUploadReadiness({
      synapse: this.synapse,
      fileSize: size,
      autoConfigureAllowances: this.privateKeyMode,
    });
    if (readiness.status !== 'ready') {
      throw new Error(
        `Filecoin account is not ready: ${readiness.validation.errorMessage ?? ''} ${readiness.validation.helpMessage ?? ''} ${readiness.suggestions.join(' ')}`.trim(),
      );
    }
  }

  private carStream(path: string): ReadableStream<Uint8Array> {
    return Readable.toWeb(createReadStream(path)) as unknown as ReadableStream<Uint8Array>;
  }

  /** Our data sets that still accept pieces, at every provider. */
  private async ourDataSets() {
    return await listDataSets(this.synapse, {
      filter: (d) => isOpen(d) && d.metadata.source === DATA_SET_METADATA.source,
    });
  }

  async pieceCid(car: FinishedCar): Promise<string> {
    return (await calculate(this.carStream(car.path))).toString();
  }

  /**
   * One active copy per configured provider. Copies can exist without a
   * manifest: a run can stop, or time out, after the provider added the piece.
   */
  async findCopies(pieceCid: string): Promise<{ copies: PieceCopy[]; missing: string[] }> {
    const wanted = this.settings.providerIds.map(String);
    const copies = new Map<string, PieceCopy>();
    for (const summary of await this.ourDataSets()) {
      const provider = summary.provider;
      if (!provider || !wanted.includes(String(provider.id)) || copies.has(String(provider.id))) continue;
      const detail = await getDetailedDataSet(this.synapse, summary.dataSetId, { includePieces: true });
      const piece = (detail.pieces ?? []).find((p) => p.pieceCid === pieceCid && p.status === 'ACTIVE');
      if (!piece) continue;
      copies.set(String(provider.id), {
        providerId: String(provider.id),
        dataSetId: String(summary.dataSetId),
        pieceId: String(piece.pieceId),
        retrievalUrl: getDownloadURL(provider, pieceCid),
      });
    }
    return { copies: [...copies.values()], missing: wanted.filter((id) => !copies.has(id)) };
  }

  async upload(car: FinishedCar, name: string, pieceCid: string): Promise<PieceCopy[]> {
    const root = CID.decode(car.root);
    let { copies, missing } = await this.findCopies(pieceCid);
    if (copies.length > 0) {
      log.info('Piece is already stored at some providers', {
        name,
        pieceCid,
        providers: copies.map((c) => c.providerId),
        missing,
      });
    }
    if (missing.length > 0) await this.ready(car.bytes);

    for (let attempt = 1; attempt <= RETRIES && missing.length > 0; attempt++) {
      if (attempt > 1) await sleep(30_000 * attempt);
      try {
        const result = await executeUpload(this.synapse, this.carStream(car.path), root, {
          logger: this.logger,
          contextId: name,
          providerIds: missing.map(BigInt),
          copies: missing.length,
          metadata: DATA_SET_METADATA,
          pieceMetadata: { name },
          ipniValidation: { enabled: true },
        });
        if (result.pieceCid !== pieceCid) {
          throw new Error(`Piece CID ${result.pieceCid} differs from the computed ${pieceCid}`);
        }
        for (const failed of result.failedAttempts) {
          log.warn('A provider did not store the piece', { name, providerId: failed.providerId, error: failed.error });
        }
        if (!result.ipniValidated) log.warn('IPNI did not confirm the CIDs yet', { name, pieceCid });
        for (const copy of result.copies) {
          if (!copies.some((c) => c.providerId === copy.providerId.toString())) copies.push(toCopy(copy));
        }
        missing = missing.filter((id) => !copies.some((c) => c.providerId === id));
      } catch (error) {
        log.warn('Upload attempt failed', { name, attempt, error: String(error) });
        // The attempt can fail after a provider added the piece (a timeout,
        // for example). Such copies count, so the next attempt skips them.
        // If this check fails too, stop: a blind retry could pay twice.
        ({ copies, missing } = await this.findCopies(pieceCid));
      }
    }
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
    if ((await getPdpDataSet(this.synapse.client, { dataSetId })) == null) {
      log.warn('The data set is gone, and its pieces with it', { dataSetId });
      return [];
    }
    const detail = await getDetailedDataSet(this.synapse, dataSetId, { includePieces: true });
    return (detail.pieces ?? [])
      .filter((p) => p.pieceCid === pieceCid && (KEPT_STATUSES as readonly string[]).includes(p.status))
      .map((p) => p.pieceId);
  }

  async removePiece(pieceCid: string, copies: PieceCopy[]): Promise<string[]> {
    // Look in all our data sets, not only in the listed copies: the
    // configured providers can change, and a data set can hold a piece twice.
    const dataSetIds = new Set(copies.map((c) => c.dataSetId));
    for (const dataSet of await this.ourDataSets()) dataSetIds.add(String(dataSet.dataSetId));

    const transactions: string[] = [];
    for (const id of dataSetIds) {
      const dataSetId = BigInt(id);
      const pieceIds = await this.keptPieceIds(dataSetId, pieceCid);
      if (pieceIds.length === 0) continue;
      const context = await this.synapse.storage.createContext({ dataSetId });
      const hash = await context.deletePieces({ pieces: pieceIds });
      const receipt = await this.synapse.client.waitForTransactionReceipt({ hash, timeout: 600_000 });
      if (receipt.status !== 'success') {
        throw new Error(`The removal of piece ${pieceCid} from data set ${id} failed on-chain (transaction ${hash})`);
      }
      // Trust the chain, not the transaction: read the piece again.
      for (let check = 1; (await this.keptPieceIds(dataSetId, pieceCid)).length > 0; check++) {
        if (check >= REMOVAL_CHECKS) {
          throw new Error(`Piece ${pieceCid} is still active in data set ${id} after its removal (transaction ${hash})`);
        }
        await sleep(30_000);
      }
      log.info('Scheduled the piece removal', { dataSetId, pieceCid, pieceIds, transaction: hash });
      transactions.push(hash);
    }
    if (transactions.length === 0) log.info('No copy of the piece is left to remove', { pieceCid });
    return transactions;
  }
}
