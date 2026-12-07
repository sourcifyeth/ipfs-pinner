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
import { checkUploadReadiness, executeUpload } from 'filecoin-pin/core/upload';
import { removePiece } from 'filecoin-pin/core/piece';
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

  async upload(car: FinishedCar, name: string): Promise<UploadResult> {
    await this.ready(car.bytes);
    const root = CID.decode(car.root);
    const copies: PieceCopy[] = [];
    let pieceCid: string | undefined;
    let missing = [...this.settings.providerIds];

    for (let attempt = 1; attempt <= RETRIES && missing.length > 0; attempt++) {
      if (attempt > 1) await sleep(30_000 * attempt);
      try {
        const stream = Readable.toWeb(createReadStream(car.path)) as unknown as ReadableStream<Uint8Array>;
        const result = await executeUpload(this.synapse, stream, root, {
          logger: this.logger,
          contextId: name,
          providerIds: missing,
          copies: missing.length,
          metadata: DATA_SET_METADATA,
          pieceMetadata: { name },
          ipniValidation: { enabled: true },
        });
        if (pieceCid !== undefined && result.pieceCid !== pieceCid) {
          throw new Error(`Piece CID changed between attempts: ${pieceCid} then ${result.pieceCid}`);
        }
        pieceCid = result.pieceCid;
        for (const copy of result.copies) copies.push(toCopy(copy));
        for (const failed of result.failedAttempts) {
          log.warn('A provider did not store the piece', { name, providerId: failed.providerId, error: failed.error });
        }
        if (!result.ipniValidated) log.warn('IPNI did not confirm the CIDs yet', { name, pieceCid });
      } catch (error) {
        log.warn('Upload attempt failed', { name, attempt, error: String(error) });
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
    const transactions: string[] = [];
    for (const copy of copies) {
      const context = await this.synapse.storage.createContext({ dataSetId: BigInt(copy.dataSetId) });
      const tx = await removePiece(pieceCid, context, {
        synapse: this.synapse,
        waitForConfirmation: true,
        logger: this.logger,
      });
      transactions.push(tx);
    }
    return transactions;
  }
}
