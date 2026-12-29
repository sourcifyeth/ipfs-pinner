// Settings from environment variables. Every setting has one name and one
// meaning; README.md lists them.

export type Mode = 'incremental' | 'backfill' | 'unpin' | 'monitor';
export type Network = 'mainnet' | 'calibration';

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === '') {
    throw new Error(`Missing environment variable ${name}`);
  }
  return value;
}

function number(name: string, fallback: number): number {
  const value = Number(env(name, String(fallback)));
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Environment variable ${name} must be a number >= 0`);
  }
  return value;
}

export interface Config {
  mode: Mode;
  tables: string[];
  batchRows: number;
  carMaxFiles: number;
  carMaxBytes: number;
  maxBytesPerSecond: number;
  lagMinutes: number;
  maxRunMinutes: number;
  /** Only for tests: the first incremental run starts here, not at "now - lag". */
  incrementalStart?: string;
  network: Network;
  providerIds: bigint[];
  monitorSample: number;
  minRunwayDays: number;
  minSessionDays: number;
  /** Uploads stop when the owner wallet has less than 0.1 FIL. */
  minFil: number;
}

export function readConfig(): Config {
  const mode = env('MODE', 'incremental') as Mode;
  if (!['incremental', 'backfill', 'unpin', 'monitor'].includes(mode)) {
    throw new Error(`Unknown MODE ${mode}`);
  }
  const network = env('FILECOIN_NETWORK', 'mainnet') as Network;
  if (network !== 'mainnet' && network !== 'calibration') {
    throw new Error(`Unknown FILECOIN_NETWORK ${network}`);
  }
  const providerIds = (process.env.PROVIDER_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '')
    .map((id) => BigInt(id));
  return {
    mode,
    tables: env('TABLES', 'sources,compiled_contracts_metadata').split(','),
    batchRows: number('BATCH_ROWS', 500),
    carMaxFiles: number('CAR_MAX_FILES', 200_000),
    carMaxBytes: number('CAR_MAX_BYTES', 512 * 1024 * 1024),
    maxBytesPerSecond: number('MAX_BYTES_PER_SECOND', 0),
    lagMinutes: number('LAG_MINUTES', 60),
    maxRunMinutes: number('MAX_RUN_MINUTES', 0),
    incrementalStart: process.env.INCREMENTAL_START || undefined,
    network,
    providerIds,
    monitorSample: number('MONITOR_SAMPLE', 20),
    minRunwayDays: number('MIN_RUNWAY_DAYS', 30),
    minSessionDays: number('MIN_SESSION_DAYS', 30),
    minFil: number('MIN_FIL', 0.2),
  };
}
