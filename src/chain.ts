// The monitor's read-only view of the chain, through Filecoin Pin.

import {
  AddPiecesPermission,
  CreateDataSetPermission,
  fromSecp256k1,
  SchedulePieceRemovalsPermission,
} from '@filoz/synapse-core/session-key';
import { getDetailedDataSet } from 'filecoin-pin/core/data-set';
import { getStorageRunway } from 'filecoin-pin/core/payments';
import { calibration, mainnet } from 'filecoin-pin/core/synapse';
import { connectSynapse, type FilecoinSettings } from './filecoin.js';
import type { ChainView } from './monitor.js';

export async function filecoinChainView(settings: FilecoinSettings): Promise<ChainView> {
  const synapse = await connectSynapse(settings, 'read-only');
  return {
    async dataSet(dataSetId) {
      const summary = await getDetailedDataSet(synapse, BigInt(dataSetId), { includePieces: true });
      return {
        live: summary.isLive,
        pieces: new Map((summary.pieces ?? []).map((p) => [p.pieceCid, p.status as string])),
      };
    },
    async runwayDays() {
      const runway = await getStorageRunway(synapse);
      return runway.state === 'no-spend' ? Infinity : runway.runwayDays;
    },
    async sessionExpiry() {
      const sessionKey = process.env.SESSION_KEY;
      const walletAddress = process.env.WALLET_ADDRESS;
      if (!sessionKey || !walletAddress) return undefined;
      const key = fromSecp256k1({
        privateKey: sessionKey as `0x${string}`,
        root: walletAddress as `0x${string}`,
        chain: settings.network === 'mainnet' ? mainnet : calibration,
      });
      const needed = [CreateDataSetPermission, AddPiecesPermission, SchedulePieceRemovalsPermission];
      await key.syncExpirations(needed);
      const first = needed.map((p) => key.expirations[p] ?? 0n).reduce((a, b) => (a < b ? a : b));
      return new Date(Number(first) * 1000);
    },
  };
}
