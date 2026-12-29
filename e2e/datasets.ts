// Lists the data sets of WALLET_ADDRESS (read-only): id, provider, metadata, live.
import { listDataSets } from 'filecoin-pin/core/data-set';
import { connectSynapse } from '../src/filecoin-api.js';

const network = (process.env.FILECOIN_NETWORK ?? 'calibration') as 'mainnet' | 'calibration';
const synapse = await connectSynapse({ network, providerIds: [] }, 'read-only');
for (const d of await listDataSets(synapse)) {
  console.log(JSON.stringify({ id: String(d.dataSetId), provider: String(d.provider?.id), live: d.isLive, metadata: d.metadata }));
}
process.exit(0);
