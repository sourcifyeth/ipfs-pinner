// Prints the status of each piece in one data set (read-only): node e2e/pieces.ts <dataSetId>
import { getDetailedDataSet } from 'filecoin-pin/core/data-set';
import { connectSynapse } from '../src/filecoin-api.js';

const network = (process.env.FILECOIN_NETWORK ?? 'calibration') as 'mainnet' | 'calibration';
const synapse = await connectSynapse({ network, providerIds: [] }, 'read-only');
const dataSet = await getDetailedDataSet(synapse, BigInt(process.argv[2]), { includePieces: true });
for (const piece of dataSet.pieces ?? []) console.log(String(piece.pieceId), piece.status, piece.pieceCid);
process.exit(0);
