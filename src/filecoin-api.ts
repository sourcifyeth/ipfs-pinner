// The calls to Filecoin, through Filecoin Pin and the Synapse SDK. No decisions
// here: filecoin.ts and chain.ts make them, and tests give those a fake.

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
import type { Network } from './config.js';
import { redact } from './log.js';
import type { PieceCopy } from './uploader.js';

/**
 * Data set metadata. The SDK puts our pieces into the data set at each
 * provider that has this tag, and creates the data set if there is none.
 */
export const DATA_SET_METADATA = { source: process.env.DATA_SET_SOURCE || 'sourcify-ipfs-pinner' };

/**
 * Statuses of a piece that is still stored and paid. ONCHAIN_ORPHANED: the
 * chain has the piece, but the provider's own list does not.
 */
export const KEPT_STATUSES: readonly string[] = ['ACTIVE', 'ONCHAIN_ORPHANED'];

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

/** One of our data sets (it has our tag) that is live on-chain. */
export interface OurDataSet {
  id: bigint;
  providerId?: string;
  /** False when the data set was terminated: it takes no pieces and ends soon. */
  open: boolean;
  retrievalUrl(pieceCid: string): string;
}

export interface Piece {
  id: bigint;
  cid: string;
  status: string;
}

export interface AddResult {
  pieceCid: string;
  copies: PieceCopy[];
  failed: { providerId?: string; error: string }[];
  ipniValidated: boolean;
}

export interface FilecoinApi {
  pieceCid(path: string): Promise<string>;
  ourDataSets(): Promise<OurDataSet[]>;
  /** undefined: the data set does not exist (any more). */
  dataSet(id: bigint): Promise<{ open: boolean; pieces: Piece[] } | undefined>;
  /** Throws when the account cannot pay for an upload of this size. */
  ready(size: number): Promise<void>;
  add(car: { path: string; root: Buffer }, name: string, providerIds: string[]): Promise<AddResult>;
  remove(dataSetId: bigint, pieceIds: bigint[]): Promise<{ transaction: string; success: boolean }>;
}

const carStream = (path: string) => Readable.toWeb(createReadStream(path)) as unknown as ReadableStream<Uint8Array>;

export function filecoinApi(synapse: Synapse, autoConfigureAllowances = false): FilecoinApi {
  const logger = pinoLogger();
  return {
    async pieceCid(path) {
      return (await calculate(carStream(path))).toString();
    },
    async ourDataSets() {
      const found = await listDataSets(synapse, {
        filter: (d) => d.isLive && d.metadata.source === DATA_SET_METADATA.source,
      });
      return found.map((d) => ({
        id: d.dataSetId,
        providerId: d.provider ? String(d.provider.id) : undefined,
        open: isOpen(d),
        retrievalUrl: (pieceCid) => (d.provider ? getDownloadURL(d.provider, pieceCid) : ''),
      }));
    },
    async dataSet(id) {
      if ((await getPdpDataSet(synapse.client, { dataSetId: id })) == null) return undefined;
      const detail = await getDetailedDataSet(synapse, id, { includePieces: true });
      const pieces = (detail.pieces ?? []).map((p) => ({ id: p.pieceId, cid: p.pieceCid, status: p.status as string }));
      return { open: isOpen(detail), pieces };
    },
    async ready(size) {
      // With the wallet key, this also sets the payment allowances once. A
      // session key cannot do that; the owner does it (deploy/wallet-setup.md).
      const readiness = await checkUploadReadiness({ synapse, fileSize: size, autoConfigureAllowances });
      if (readiness.status !== 'ready') {
        throw new Error(
          `Filecoin account is not ready: ${readiness.validation.errorMessage ?? ''} ${readiness.validation.helpMessage ?? ''} ${readiness.suggestions.join(' ')}`.trim(),
        );
      }
    },
    async add(car, name, providerIds) {
      const result = await executeUpload(synapse, carStream(car.path), CID.decode(car.root), {
        logger,
        contextId: name,
        providerIds: providerIds.map(BigInt),
        copies: providerIds.length,
        metadata: DATA_SET_METADATA,
        pieceMetadata: { name },
        ipniValidation: { enabled: true },
      });
      return {
        pieceCid: result.pieceCid,
        copies: result.copies.map(toCopy),
        failed: result.failedAttempts.map((f) => ({ providerId: f.providerId?.toString(), error: String(f.error) })),
        ipniValidated: result.ipniValidated === true,
      };
    },
    async remove(dataSetId, pieceIds) {
      const context = await synapse.storage.createContext({ dataSetId });
      const hash = await context.deletePieces({ pieces: pieceIds });
      const receipt = await synapse.client.waitForTransactionReceipt({ hash, timeout: 600_000 });
      return { transaction: hash, success: receipt.status === 'success' };
    },
  };
}
