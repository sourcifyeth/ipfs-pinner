// Locks in the state store, so that two runs do not work on the same state.
//
// Each pin mode holds its own lock, so the daily job can run during the
// backfill. The unpin mode holds all locks: a row that a pin run has read,
// but not yet written to a manifest, would escape the unpin.
//
// A lock ends by itself (TTL_MS) when its run was killed. A live run renews
// it. A run that lost its lock must stop at once.

import { randomUUID } from 'node:crypto';
import { log, sleep } from './log.js';
import type { StateStore } from './state.js';

interface LockDocument {
  holder: string;
  /** ISO time. */
  expiresAt: string;
}

const TTL_MS = 10 * 60_000;
const RENEW_MS = 2 * 60_000;
const POLL_MS = 15_000;

export const lockKey = (name: string) => `locks/${name}.json`;

export interface LockOptions {
  /** How long to wait for another run. Longer than TTL_MS, so a retry after a kill succeeds. */
  waitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  /** Called when the lock is lost. The default ends the process. */
  onLost?: (name: string) => void;
}

export class Locks {
  private timer?: NodeJS.Timeout;
  private renewing?: Promise<void>;
  private held = new Map<string, number>();
  private readonly holder = randomUUID();

  private constructor(
    private state: StateStore,
    private now: () => number,
    private onLost: (name: string) => void,
  ) {}

  /** Takes all the named locks, or none. Throws if one is still held after waitMs. */
  static async acquire(state: StateStore, names: string[], options: LockOptions = {}): Promise<Locks> {
    const now = options.now ?? Date.now;
    const wait = options.sleep ?? sleep;
    const locks = new Locks(
      state,
      now,
      options.onLost ??
        ((name) => {
          log.error('Lost the lock, so this run stops', { lock: name });
          process.exit(1);
        }),
    );
    const until = now() + (options.waitMs ?? 15 * 60_000);
    // Start now: a lock that is already ours must not end during the wait for the next one.
    locks.timer = setInterval(() => void locks.renew(), RENEW_MS);
    locks.timer.unref();
    // A fixed order, so two runs that need the same locks cannot block each other.
    try {
      for (const name of [...names].sort()) {
        while (!(await locks.take(name))) {
          if (now() >= until) throw new Error(`Another run holds the lock "${name}"`);
          log.info('Waiting for another run', { lock: name });
          await wait(POLL_MS);
          await locks.renew();
        }
      }
      // Work starts only when all locks are ours at the same time.
      await locks.renew();
      if (names.some((name) => !locks.held.has(name))) {
        throw new Error(`Lost a lock while waiting for all of: ${names.join(', ')}`);
      }
      return locks;
    } catch (error) {
      await locks.release();
      throw error;
    }
  }

  /**
   * Takes a free lock, or renews our own. A renewal fails when another run
   * had the lock in the meantime, also when that run is finished.
   */
  private async take(name: string, renewal = false): Promise<boolean> {
    const current = await this.state.readVersion<LockDocument>(lockKey(name));
    const ours = current?.value.holder === this.holder;
    const free = !current || Date.parse(current.value.expiresAt) <= this.now();
    if (!ours && (renewal || !free)) return false;
    const expires = this.now() + TTL_MS;
    const value: LockDocument = { holder: this.holder, expiresAt: new Date(expires).toISOString() };
    if (!(await this.state.writeIf(lockKey(name), value, current?.version ?? null))) {
      // The client can send a write twice after a network error. Then the
      // second one fails, although the lock is ours.
      const after = await this.state.readVersion<LockDocument>(lockKey(name));
      if (after?.value.holder !== this.holder) return false;
    }
    this.held.set(name, expires);
    return true;
  }

  /** Two renewals at the same time would take the lock from each other, so the second call joins the first. */
  renew(): Promise<void> {
    this.renewing ??= this.renewAll().finally(() => (this.renewing = undefined));
    return this.renewing;
  }

  private async renewAll(): Promise<void> {
    for (const [name, expires] of [...this.held]) {
      let ours = true;
      try {
        ours = await this.take(name, true);
      } catch (error) {
        log.warn('Could not renew the lock', { lock: name, error: String(error) });
        // Try again at the next interval, but stop before another run can take it.
        ours = expires - this.now() > RENEW_MS;
      }
      if (!ours && this.held.has(name)) {
        this.held.delete(name);
        this.onLost(name);
      }
    }
  }

  async release(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    const names = [...this.held.keys()];
    this.held.clear();
    for (const name of names) {
      const current = await this.state.readVersion<LockDocument>(lockKey(name));
      if (current?.value.holder !== this.holder) continue;
      const value: LockDocument = { holder: this.holder, expiresAt: new Date(0).toISOString() };
      await this.state.writeIf(lockKey(name), value, current.version);
    }
  }
}
