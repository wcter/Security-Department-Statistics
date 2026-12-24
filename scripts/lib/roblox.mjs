/**
 * Minimal, rate-limit-aware Roblox API client.
 *
 * Everything here uses public, unauthenticated endpoints. Roblox does not expose
 * group join dates or promotion history publicly, which is exactly why this project
 * snapshots the roster on a schedule and derives history from the diffs.
 */

// RGS_API_BASE points the client at a local stand-in, for tests.
const API = process.env.RGS_API_BASE || 'https://groups.roblox.com';

const UA = 'roblox-group-stats (+https://github.com/topics/roblox-group-stats)';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jitter(ms) {
  return Math.round(ms * (0.75 + Math.random() * 0.5));
}

export class RobloxClient {
  constructor(opts = {}) {
    this.maxRetries = opts.maxRetries ?? 8;
    this.timeout = opts.requestTimeoutMs ?? 25000;
    this.baseBackoff = opts.baseBackoffMs ?? 4000;
    this.maxBackoff = opts.maxBackoffMs ?? 60000;
    // Roblox appears to allow about 30 of these requests a minute, and a full check
    // needs about 37. Sprinting into the limit is what used to lose whole roles.
    this.minGap = opts.minRequestGapMs ?? 2100;
    this.stats = { requests: 0, retries: 0, rateLimited: 0, errors: 0 };
    // Global cooldown: when one request gets 429'd, every other in-flight worker
    // waits too. Without this, a pool of N workers just burns N retries per limit.
    this._cooldownUntil = 0;
    this._nextSlot = 0;
  }

  /** Wait out any cooldown, then take the next free request slot. */
  async _takeTurn() {
    for (;;) {
      const now = Date.now();
      const at = Math.max(this._cooldownUntil, this._nextSlot);
      if (at <= now) {
        this._nextSlot = now + this.minGap;
        return;
      }
      await sleep(at - now);
    }
  }

  _cooldown(ms) {
    this._cooldownUntil = Math.max(this._cooldownUntil, Date.now() + ms);
  }

  async request(url, init = {}) {
    let attempt = 0;
    let backoff = this.baseBackoff;

    for (;;) {
      await this._takeTurn();

      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), this.timeout);

      try {
        this.stats.requests++;
        const res = await fetch(url, {
          ...init,
          signal: ctl.signal,
          headers: {
            accept: 'application/json',
            'user-agent': UA,
            ...(init.body ? { 'content-type': 'application/json' } : {}),
            ...(init.headers || {}),
          },
        });
        clearTimeout(timer);

        if (res.status === 429) {
          this.stats.rateLimited++;
          const retryAfter = Number(res.headers.get('retry-after'));
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.max(retryAfter * 1000, jitter(backoff))
            : jitter(backoff);
          this._cooldown(waitMs);
          if (++attempt > this.maxRetries) throw new Error(`429 after ${attempt} attempts: ${url}`);
          this.stats.retries++;
          backoff = Math.min(backoff * 2, this.maxBackoff);
          continue;
        }

        if (res.status === 404) return null;

        if (res.status >= 500 || res.status === 408) {
          if (++attempt > this.maxRetries) throw new Error(`HTTP ${res.status}: ${url}`);
          this.stats.retries++;
          await sleep(jitter(backoff));
          backoff = Math.min(backoff * 2, this.maxBackoff);
          continue;
        }

        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status} ${url} :: ${body.slice(0, 300)}`);
        }

        return await res.json();
      } catch (err) {
        clearTimeout(timer);
        const transient =
          err.name === 'AbortError' ||
          err.name === 'TimeoutError' ||
          /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(String(err.message));

        if (!transient || ++attempt > this.maxRetries) {
          this.stats.errors++;
          throw err;
        }
        this.stats.retries++;
        await sleep(jitter(backoff));
        backoff = Math.min(backoff * 2, this.maxBackoff);
      }
    }
  }

  /** Group name, description, owner, memberCount, shout. */
  getGroup(groupId) {
    return this.request(`${API}/v1/groups/${groupId}`);
  }

  /** All roles with id, name, rank (0-255) and memberCount. */
  async getRoles(groupId) {
    const data = await this.request(`${API}/v1/groups/${groupId}/roles`);
    return (data?.roles || []).sort((a, b) => a.rank - b.rank);
  }

  /**
   * Every member of one role, following the cursor to the end.
   * onPage receives each batch so the caller can stream instead of buffering.
   */
  async eachRoleMember(groupId, roleId, onPage, { pageSize = 100 } = {}) {
    let cursor = '';
    let pages = 0;
    let total = 0;

    do {
      const url =
        `${API}/v1/groups/${groupId}/roles/${roleId}/users` +
        `?limit=${pageSize}&sortOrder=Asc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;

      const page = await this.request(url);
      if (!page) throw new Error(`Role ${roleId} not found (404)`); // never pass off half a list as all of it

      const users = page.data || [];
      total += users.length;
      pages++;
      await onPage(users);

      cursor = page.nextPageCursor || '';
      // Defensive: a malformed cursor loop would otherwise spin forever.
      if (pages > 20000) throw new Error(`Runaway pagination on role ${roleId}`);
    } while (cursor);

    return { pages, total };
  }
}
