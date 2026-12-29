// The monitor's read-only view of the chain, through Filecoin Pin.

import {
  AddPiecesPermission,
  CreateDataSetPermission,
  fromSecp256k1,
  SchedulePieceRemovalsPermission,
} from '@filoz/synapse-core/session-key';
import { getStorageRunway } from 'filecoin-pin/core/payments';
import { calibration, mainnet } from 'filecoin-pin/core/synapse';
import { getBalance } from 'viem/actions';
import { type FilecoinSettings, KEPT_STATUSES, type Piece, connectSynapse, filecoinApi } from './filecoin-api.js';
import type { ChainView } from './monitor.js';

/** One status per piece CID. A data set can list a piece more than once; one active ID is enough. */
export function strongestStatus(pieces: Piece[]): Map<string, string> {
  const rank = (status?: string) => ['ONCHAIN_ORPHANED', 'ACTIVE'].indexOf(status ?? '');
  const out = new Map<string, string>();
  for (const { cid, status } of pieces) if (!out.has(cid) || rank(status) > rank(out.get(cid))) out.set(cid, status);
  return out;
}

export async function filecoinChainView(settings: FilecoinSettings): Promise<ChainView> {
  const synapse = await connectSynapse(settings, 'read-only');
  const api = filecoinApi(synapse);
  return {
    async dataSet(dataSetId) {
      const dataSet = await api.dataSet(BigInt(dataSetId));
      return { live: dataSet?.open ?? false, pieces: strongestStatus(dataSet?.pieces ?? []) };
    },
    async storedPieces() {
      const out = new Set<string>();
      for (const { id } of await api.ourDataSets()) {
        for (const p of (await api.dataSet(id))?.pieces ?? []) if (KEPT_STATUSES.includes(p.status)) out.add(p.cid);
      }
      return out;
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
