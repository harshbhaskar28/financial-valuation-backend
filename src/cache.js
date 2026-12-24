const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_ENTRIES = 1000;

class TtlCache {
  constructor({ dir, maxEntries = MAX_ENTRIES, now = Date.now } = {}) {
    this.dir = dir || null;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
    this.pending = new Map();
  }

  file(key) {
    return path.join(this.dir, `${crypto.createHash('sha1').update(key).digest('hex')}.json`);
  }

  read(key) {
    let entry = this.entries.get(key);
    if (!entry && this.dir) {
      try {
        entry = JSON.parse(fs.readFileSync(this.file(key), 'utf8'));
        this.remember(key, entry);
      } catch {
        return undefined;
      }
    }
    return entry;
  }

  remember(key, entry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }

  write(key, entry) {
    this.remember(key, entry);
    if (!this.dir) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.file(key), JSON.stringify(entry));
    } catch (error) {
      console.warn(`Cache write failed: ${error.message}`);
    }
  }

  describe(entry, hit, stale = false) {
    return {
      value: entry.value,
      meta: {
        hit,
        stale,
        fetchedAt: new Date(entry.fetchedAt).toISOString(),
        expiresAt: new Date(entry.expiresAt).toISOString()
      }
    };
  }

  // Concurrent misses share one load; an expired value is served if reloading fails.
  // isCurrent rejects a stored value that was derived from superseded inputs.
  async wrap(key, ttlMs, loader, isCurrent = () => true) {
    const stored = this.read(key);
    const cached = stored && isCurrent(stored.value) ? stored : undefined;
    if (cached && cached.expiresAt > this.now()) return this.describe(cached, true);

    if (!this.pending.has(key)) {
      const load = (async () => {
        const value = await loader();
        const fetchedAt = this.now();
        const entry = { value, fetchedAt, expiresAt: fetchedAt + (typeof ttlMs === 'function' ? ttlMs(value) : ttlMs) };
        this.write(key, entry);
        return entry;
      })().finally(() => this.pending.delete(key));
      this.pending.set(key, load);
    }

    try {
      return this.describe(await this.pending.get(key), false);
    } catch (error) {
      if (cached && error.status !== 404) return this.describe(cached, true, true);
      throw error;
    }
  }

  clear() {
    this.entries.clear();
    this.pending.clear();
  }
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const TTL = {
  quote: MINUTE,
  search: HOUR,
  macro: HOUR,
  financials: 12 * HOUR,
  targets: 6 * HOUR,
  partial: 5 * MINUTE,
  profile: 24 * HOUR,
  reference: 24 * HOUR
};

const cache = new TtlCache({ dir: process.env.CACHE_DIR });

module.exports = { TtlCache, TTL, cache };
