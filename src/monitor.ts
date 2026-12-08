// The monitor mode. It checks, from outside, that the goal holds: each file
// can be found and fetched by its CID. It also checks what keeps the goal
// true in the future: two copies per CAR file, live data sets, enough money,
// and a session key that does not expire soon.
//
// Every failed check is logged as ERROR, and the run exits with code 1, so
// the alert on failed Cloud Run executions fires.

import { createHash } from 'node:crypto';
import type { Config } from './config.js';
import { log, sleep } from './log.js';
import { type Entry, type Manifest, isLive, listManifests, readEntries } from './manifest.js';
import type { StateStore } from './state.js';
import { cidFromString } from './unixfs.js';

/** What the monitor reads from the chain. A fake in tests. */
export interface ChainView {
  /** Is the data set live, and the status of each piece in it (by piece CID). */
  dataSet(dataSetId: string): Promise<{ live: boolean; pieces: Map<string, string> }>;
  /** Days until the payment account needs a top-up. */
  runwayDays(): Promise<number>;
  /** When the first of the session key's grants expires. undefined: no session key in use. */
  sessionExpiry(): Promise<Date | undefined>;
}

export interface MonitorDeps {
  config: Config;
  state: StateStore;
  chain: ChainView;
  fetch?: typeof fetch;
  now?: () => Date;
  random?: () => number;
  /** IPNI server. */
  ipniUrl?: string;
  /** Pause function. Tests pass one that does not wait. */
  sleep?: (ms: number) => Promise<unknown>;
}

export interface MonitorReport {
  ok: boolean;
  failures: string[];
  checked: { manifests: number; files: number };
}

/** Max days without a new incremental CAR file. Sourcify gets new verifications every day. */
const MAX_DAYS_WITHOUT_CAR = 3;

/** Tries per request. A provider answers 429 when the monitor asks too fast. */
const TRIES = 4;
/** Pause between two requests, so the monitor does not cause the 429 itself. */
const REQUEST_GAP_MS = 300;

function sample<T>(items: T[], count: number, random: () => number): T[] {
  const copy = [...items];
  const out: T[] = [];
  while (out.length < count && copy.length > 0) {
    out.push(copy.splice(Math.floor(random() * copy.length), 1)[0]);
  }
  return out;
}

/**
 * Fetches a URL. On 429 or a 5xx answer, or a network error, it waits
 * (Retry-After, or 2, 4, 8 seconds) and tries again.
 */
async function fetchPatiently(
  http: typeof fetch,
  url: string,
  init: RequestInit,
  wait: (ms: number) => Promise<unknown>,
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    await wait(REQUEST_GAP_MS);
    let response: Response | undefined;
    try {
      response = await http(url, init);
    } catch (error) {
      if (attempt >= TRIES) throw error;
    }
    if (response && response.status !== 429 && response.status < 500) return response;
    if (response && attempt >= TRIES) return response;
    const retryAfter = Number(response?.headers.get('retry-after'));
    await wait(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
  }
}

export async function monitor(deps: MonitorDeps): Promise<MonitorReport> {
  const { config, state, chain } = deps;
  const http = deps.fetch ?? fetch;
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? (() => new Date());
  const random = deps.random ?? Math.random;
  const ipni = deps.ipniUrl ?? 'https://cid.contact';
  const failures: string[] = [];
  const fail = (message: string, fields: Record<string, unknown> = {}) => {
    failures.push(message);
    log.error(message, fields);
  };

  const manifests = (await listManifests(state)).filter(isLive);
  const expected = config.providerIds.map(String).sort();

  // 1. Two copies per CAR file, at the configured providers, in live data
  //    sets that still list the piece.
  const dataSets = new Map<string, { live: boolean; pieces: Map<string, string> }>();
  for (const manifest of manifests) {
    const providers = manifest.copies.map((c) => c.providerId).sort();
    if (JSON.stringify(providers) !== JSON.stringify(expected)) {
      fail('CAR file is not at the expected providers', { name: manifest.name, providers, expected });
    }
    for (const copy of manifest.copies) {
      let dataSet = dataSets.get(copy.dataSetId);
      if (!dataSet) {
        dataSet = await chain.dataSet(copy.dataSetId);
        dataSets.set(copy.dataSetId, dataSet);
      }
      if (!dataSet.live) {
        fail('Data set is not live', { name: manifest.name, dataSetId: copy.dataSetId });
      }
      const status = dataSet.pieces.get(manifest.pieceCid);
      if (status !== 'ACTIVE') {
        fail('Piece is not active in the data set', {
          name: manifest.name,
          dataSetId: copy.dataSetId,
          pieceCid: manifest.pieceCid,
          status: status ?? 'missing',
        });
      }
    }
  }

  // 2. The incremental job still produces CAR files.
  const incremental = manifests.filter((m) => m.mode === 'incremental');
  const latest = incremental.map((m) => m.createdAt).sort().at(-1);
  if (latest && now().getTime() - Date.parse(latest) > MAX_DAYS_WITHOUT_CAR * 86_400_000) {
    fail('No new incremental CAR file for too long', { latest });
  }

  // 3. Sample files: IPNI knows each provider for the CID, and each provider
  //    serves the block. The newest CAR file is always in the sample.
  const picked: { manifest: Manifest; entry: Entry }[] = [];
  const newest = [...manifests].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).at(-1);
  const chosen = sample(manifests, Math.max(0, config.monitorSample - 1), random);
  if (newest && !chosen.includes(newest)) chosen.push(newest);
  for (const manifest of chosen) {
    const entries = await readEntries(state, manifest.name);
    const each = Math.max(1, Math.floor(config.monitorSample / chosen.length));
    for (const entry of sample(entries, each, random)) picked.push({ manifest, entry });
  }
  for (const { manifest, entry } of picked) {
    const digest = cidFromString(entry.cid).subarray(2);
    let providers = '';
    try {
      const response = await fetchPatiently(
        http,
        `${ipni}/routing/v1/providers/${entry.cid}`,
        { headers: { Accept: 'application/json' } },
        wait,
      );
      providers = response.ok ? await response.text() : '';
    } catch (error) {
      log.warn('IPNI request failed', { cid: entry.cid, error: String(error) });
    }
    for (const copy of manifest.copies) {
      const origin = new URL(copy.retrievalUrl).origin;
      const host = new URL(copy.retrievalUrl).hostname;
      if (!providers.includes(host)) {
        fail('IPNI does not list the provider for the CID', { cid: entry.cid, providerId: copy.providerId, host });
      }
      try {
        const response = await fetchPatiently(
          http,
          `${origin}/ipfs/${entry.cid}`,
          { headers: { Accept: 'application/vnd.ipld.raw' } },
          wait,
        );
        const block = Buffer.from(await response.arrayBuffer());
        const hash = createHash('sha256').update(block).digest();
        if (!response.ok || !hash.equals(digest)) {
          fail('Provider does not serve the block for the CID', {
            cid: entry.cid,
            providerId: copy.providerId,
            status: response.status,
          });
        }
      } catch (error) {
        fail('Provider does not serve the block for the CID', {
          cid: entry.cid,
          providerId: copy.providerId,
          error: String(error),
        });
      }
    }
  }

  // 4. Money and keys.
  const runway = await chain.runwayDays();
  if (runway < config.minRunwayDays) {
    fail('Payment runway is short: top up the Filecoin Pay deposit', { runwayDays: runway });
  }
  const expiry = await chain.sessionExpiry();
  if (expiry && expiry.getTime() - now().getTime() < config.minSessionDays * 86_400_000) {
    fail('Session key expires soon: the wallet owner must renew it', { expiry: expiry.toISOString() });
  }

  const report = {
    ok: failures.length === 0,
    failures,
    checked: { manifests: manifests.length, files: picked.length },
  };
  log.info('Monitor finished', { ...report, runwayDays: runway, sessionExpiry: expiry?.toISOString() });
  return report;
}
