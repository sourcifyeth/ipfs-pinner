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
import { getDetailedDataSet, listDataSets } from 'filecoin-pin/core/data-set';
import { checkUploadReadiness, executeUpload, getDownloadURL } from 'filecoin-pin/core/upload';
import { calibration, initializeSynapse, mainnet, type SynapseSetupConfig } from 'filecoin-pin/core/synapse';
import { configureTelemetry } from 'filecoin-pin/core/telemetry';
import { readTelemetryConfigFromEnv } from 'filecoin-pin/read-telemetry-config-from-env';
import { CID } from 'multiformats/cid';
import pino from 'pino';
import type { FinishedCar } from './car.js';
import type { Network } from './config.js';
import { log, sleep } from './log.js';
import type { PieceCopy, UploadResult, Uploader } from './uploader.js';

/**
 * Data set metadata. The SDK puts our pieces into the data set at each
 * provider that has this tag, and creates the data set if there is none.
 */
export const DATA_SET_METADATA = { source: process.env.DATA_SET_SOURCE || 'sourcify-ipfs-pinner' };

const RETRIES = 3;

export function pinoLogger() {
  // Cloud Logging reads "severity".
  return pino({
    level: process.env.LOG_LEVEL ?? 'info',
    messageKey: 'message',
    formatters: { level: (label) => ({ severity: label.toUpperCase() }) },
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

  /**
   * Active copies of a piece in our live data sets at the configured
   * providers, one per provider. A run that stopped after the upload and
   * before its manifest write left such copies.
   */
  async findCopies(pieceCid: string): Promise<PieceCopy[]> {
    const wanted = new Set(this.settings.providerIds.map(String));
    const dataSets = await listDataSets(this.synapse, {
      filter: (d) =>
        d.isLive && d.metadata.source === DATA_SET_METADATA.source && wanted.has(String(d.provider?.id)),
    });
    const copies = new Map<string, PieceCopy>();
    for (const summary of dataSets) {
      const detail = await getDetailedDataSet(this.synapse, summary.dataSetId, { includePieces: true });
      const piece = (detail.pieces ?? []).find((p) => p.pieceCid === pieceCid && p.status === 'ACTIVE');
      const provider = summary.provider;
      if (!piece || !provider || copies.has(String(provider.id))) continue;
      copies.set(String(provider.id), {
        providerId: String(provider.id),
        dataSetId: String(summary.dataSetId),
        pieceId: String(piece.pieceId),
        retrievalUrl: getDownloadURL(provider, pieceCid),
      });
    }
    return [...copies.values()];
  }

  async upload(car: FinishedCar, name: string): Promise<UploadResult> {
    const root = CID.decode(car.root);
    const expected = (await calculate(this.carStream(car.path))).toString();
    const copies = await this.findCopies(expected);
    let pieceCid: string | undefined = copies.length > 0 ? expected : undefined;
    const stored = new Set(copies.map((c) => c.providerId));
    let missing = this.settings.providerIds.filter((id) => !stored.has(id.toString()));
    if (copies.length > 0) {
      log.info('Piece is already stored at some providers', {
        name,
        pieceCid: expected,
        providers: [...stored],
        missing: missing.map(String),
      });
    }
    if (missing.length > 0) await this.ready(car.bytes);

    for (let attempt = 1; attempt <= RETRIES && missing.length > 0; attempt++) {
      if (attempt > 1) await sleep(30_000 * attempt);
      try {
        const result = await executeUpload(this.synapse, this.carStream(car.path), root, {
          logger: this.logger,
          contextId: name,
          providerIds: missing,
          copies: missing.length,
          metadata: DATA_SET_METADATA,
          pieceMetadata: { name },
          ipniValidation: { enabled: true },
        });
        if (result.pieceCid !== expected) {
          throw new Error(`Piece CID ${result.pieceCid} differs from the computed ${expected}`);
        }
        pieceCid = result.pieceCid;
        for (const copy of result.copies) {
          if (!copies.some((c) => c.providerId === copy.providerId.toString())) copies.push(toCopy(copy));
        }
        for (const failed of result.failedAttempts) {
          log.warn('A provider did not store the piece', { name, providerId: failed.providerId, error: failed.error });
        }
        if (!result.ipniValidated) log.warn('IPNI did not confirm the CIDs yet', { name, pieceCid });
      } catch (error) {
        log.warn('Upload attempt failed', { name, attempt, error: String(error) });
        // The attempt can fail after a provider added the piece (a timeout,
        // for example). Count such copies, so the next attempt skips them.
        for (const copy of await this.findCopies(expected).catch(() => [])) {
          if (!copies.some((c) => c.providerId === copy.providerId)) copies.push(copy);
        }
        if (copies.length > 0) pieceCid = expected;
      }
      const stored = new Set(copies.map((c) => c.providerId));
      missing = this.settings.providerIds.filter((id) => !stored.has(id.toString()));
    }
    if (pieceCid === undefined || missing.length > 0) {
      throw new Error(`Upload of ${name}: no copy at providers ${missing.join(', ')} after ${RETRIES} attempts`);
    }
    return { pieceCid, copies };
  }

  async removePiece(pieceCid: string, copies: PieceCopy[]): Promise<string[]> {
    // A data set can hold the same piece more than once (an upload that ran
    // again after a stop). Remove every active piece ID with this piece CID.
    const transactions: string[] = [];
    const dataSetIds = [...new Set(copies.map((c) => c.dataSetId))];
    for (const dataSetId of dataSetIds) {
      const detail = await getDetailedDataSet(this.synapse, BigInt(dataSetId), { includePieces: true });
      const pieceIds = (detail.pieces ?? [])
        .filter((p) => p.pieceCid === pieceCid && p.status === 'ACTIVE')
        .map((p) => p.pieceId);
      if (pieceIds.length === 0) {
        log.warn('No active piece to remove', { dataSetId, pieceCid });
        continue;
      }
      const context = await this.synapse.storage.createContext({ dataSetId: BigInt(dataSetId) });
      const hash = await context.deletePieces({ pieces: pieceIds });
      await this.synapse.client.waitForTransactionReceipt({ hash, timeout: 600_000 });
      log.info('Scheduled the piece removal', { dataSetId, pieceCid, pieceIds, transaction: hash });
      transactions.push(hash);
    }
    return transactions;
  }
}
