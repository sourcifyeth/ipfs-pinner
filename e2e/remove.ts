// Schedules the removal of every active copy of a piece in the given data
// sets: npx tsx e2e/remove.ts <pieceCid> <dataSetId>...
import { FilecoinUploader } from '../src/filecoin.js';

const [pieceCid, ...dataSetIds] = process.argv.slice(2);
const network = (process.env.FILECOIN_NETWORK ?? 'calibration') as 'mainnet' | 'calibration';
const providerIds = (process.env.PROVIDER_IDS ?? '').split(',').map((id) => BigInt(id));
const uploader = await FilecoinUploader.create({ network, providerIds });
const copies = dataSetIds.map((dataSetId) => ({ providerId: '', dataSetId, pieceId: '', retrievalUrl: '' }));
console.log(await uploader.removePiece(pieceCid, copies));
process.exit(0);
