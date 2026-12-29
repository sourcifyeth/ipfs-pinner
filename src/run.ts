// Entry point. MODE selects the job:
//   incremental  daily: new rows since the last run, one CAR file
//   backfill     once: every row, in primary key order, many CAR files
//   unpin        on demand: removes deleted rows from IPFS
//   monitor      daily: checks that the files can be found and fetched

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { filecoinChainView } from './chain.js';
import { readConfig } from './config.js';
import { FilecoinUploader } from './filecoin.js';
import { Locks } from './lock.js';
import { log } from './log.js';
import { monitor } from './monitor.js';
import { pin } from './pin.js';
import { PgSource } from './source.js';
import { DirStateStore, GcsStateStore, type StateStore } from './state.js';
import { unpin } from './unpin.js';
import { DirUploader, type Uploader } from './uploader.js';

async function main(): Promise<number> {
  const config = readConfig();
  const state: StateStore = process.env.STATE_BUCKET
    ? new GcsStateStore(process.env.STATE_BUCKET)
    : new DirStateStore(process.env.STATE_DIR ?? './state');
  const filecoin = { network: config.network, providerIds: config.providerIds, rpcUrl: process.env.RPC_URL };

  if (config.mode === 'monitor') {
    const report = await monitor({ config, state, chain: await filecoinChainView(filecoin) });
    return report.ok ? 0 : 1;
  }

  const uploader: Uploader = process.env.UPLOAD_DIR
    ? new DirUploader(process.env.UPLOAD_DIR)
    : await FilecoinUploader.create(filecoin);
  const workDir = await mkdtemp(join(tmpdir(), 'ipfs-pinner-'));
  const locks = await Locks.acquire(state, config.mode === 'unpin' ? ['backfill', 'incremental', 'unpin'] : [config.mode]);
  // Cloud Run sends SIGTERM before it kills a job. Free the lock, so the next
  // run does not have to wait. The journal keeps an unfinished upload.
  const stop = (signal: string) => {
    log.warn('Stopped by a signal', { signal });
    void locks.release().finally(() => process.exit(1));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    const source = await PgSource.connect();
    try {
      if (config.mode === 'unpin') await unpin({ source, state, uploader, workDir });
      else await pin({ config, source, state, uploader, workDir });
    } finally {
      await source.close();
    }
  } finally {
    await locks.release();
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    log.error(String(error?.stack ?? error));
    process.exit(1);
  },
);
