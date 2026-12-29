// The monitor's read-only view of the chain, through Filecoin Pin.

import {
  AddPiecesPermission,
  CreateDataSetPermission,
  fromSecp256k1,
  SchedulePieceRemovalsPermission,
} from '@filoz/synapse-core/session-key';
import { getPdpDataSet } from '@filoz/synapse-core/warm-storage';
import { getDetailedDataSet } from 'filecoin-pin/core/data-set';
import { getStorageRunway } from 'filecoin-pin/core/payments';
import { calibration, mainnet } from 'filecoin-pin/core/synapse';
import { getBalance } from 'viem/actions';
import { connectSynapse, type FilecoinSettings, isOpen } from './filecoin.js';
import type { ChainView } from './monitor.js';

export async function filecoinChainView(settings: FilecoinSettings): Promise<ChainView> {
  const synapse = await connectSynapse(settings, 'read-only');
  return {
    async dataSet(dataSetId) {
      if ((await getPdpDataSet(synapse.client, { dataSetId: BigInt(dataSetId) })) == null) {
        return { live: false, pieces: new Map() };
      }
      const summary = await getDetailedDataSet(synapse, BigInt(dataSetId), { includePieces: true });
      const pieces = new Map<string, string>();
      for (const { pieceCid, status } of summary.pieces ?? []) {
        // A data set can list a piece more than once. One active ID is enough.
        if (pieces.get(pieceCid) === 'ACTIVE') continue;
        if (pieces.get(pieceCid) === 'ONCHAIN_ORPHANED' && status !== 'ACTIVE') continue;
        pieces.set(pieceCid, status);
      }
      return { live: isOpen(summary), pieces };
    },
    async filBalance() {
      // Not checkFILBalance of filecoin-pin: it answers 0 when the request fails.
      const balance = await getBalance(synapse.client, { address: synapse.client.account.address });
      return Number(balance) / 1e18;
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
