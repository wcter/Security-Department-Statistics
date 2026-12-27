#!/usr/bin/env node
/**
 * Read the group's roster, compare it with the last known state, log what changed.
 *
 *   data/members.ndjson    one line per person: current role and role history
 *   data/events.ndjson     append-only log of joins, moves, departures and renames
 *   data/snapshots.ndjson  headcount per role, added when something changes
 *   data/status.json       when the group was last checked
 *   data/avatars.json      where to find each person's picture
 *
 * When nothing changed, no file is touched, so frequent checks do not mean a commit
 * every time. status.json is refreshed about once an hour regardless, so the site can
 * tell "nothing happened" apart from "the tracker is broken".
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RobloxClient } from './lib/roblox.mjs';
import { updateAvatars } from './lib/avatars.mjs';
import {
  readJSON, writeJSON, loadNDJSON, writeNDJSON, appendNDJSON, ensureDir, Logger,
} from './lib/store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.RGS_DATA_DIR || path.join(ROOT, 'data');
const F = {
  members: path.join(DATA, 'members.ndjson'),
  events: path.join(DATA, 'events.ndjson'),
  snapshots: path.join(DATA, 'snapshots.ndjson'),
  roles: path.join(DATA, 'roles.json'),
  group: path.join(DATA, 'group.json'),
  status: path.join(DATA, 'status.json'),
  avatars: path.join(DATA, 'avatars.json'),
  log: path.join(DATA, 'collect.log'),
};

const SNAPSHOT_EVERY_MS = 6 * 3600 * 1000;

/** Who holds what right now, plus the roles we failed to read. */
async function fetchRoster(client, groupId, roles, held, cfg, log) {
  const current = new Map(); // userId -> { u, d, rank, roleId, base }
  const failed = new Map();  // roleId -> role

  const readRole = async (role) => {
    const found = [];
    const { total } = await client.eachRoleMember(
      groupId, role.id, async (users) => { found.push(...users); }, { pageSize: cfg.pageSize ?? 100 }
    );
    // Roblox also says how many people to expect. A few can come or go while we read,
    // but an empty or clearly shorter list is a failed read, not a wave of departures.
    const expected = role.memberCount ?? 0;
    if ((!total && expected > 0) || total < expected - Math.max(3, expected * 0.1)) {
      throw new Error(`only ${total} of ${expected} people listed`);
    }
    for (const user of found) {
      const seen = current.get(user.userId);
      // The base role lists the entire group, and one person can hold several
      // roles. Their highest real role is the one that counts, whatever the order
      // the lists arrived in.
      if (seen && !seen.base && (role.isBase || seen.rank >= role.rank)) continue;
      current.set(user.userId, {
        u: user.username,
        d: user.displayName || user.username,
        rank: role.rank,
        roleId: role.id,
        base: !!role.isBase,
      });
    }
    log.log(`  ${role.name} (rank ${role.rank}): ${total}`);
  };

  // Rank 0 is Roblox's "Guest" and never has members. Empty roles need no request, unless
  // we know people in them: then a count of 0 may be Roblox's mistake, so look for real.
  let queue = roles
    .filter((r) => r.rank > 0 && (r.isBase || r.memberCount !== 0 || held.has(r.id)))
    .sort((a, b) => b.rank - a.rank);
  const passes = cfg.rolePasses ?? 3;
  for (let pass = 1; pass <= passes && queue.length; pass++) {
    failed.clear();
    for (const role of queue) {
      try {
        await readRole(role);
      } catch (err) {
        failed.set(role.id, role);
        log.log(`  !! ${role.name} failed (pass ${pass}/${passes}): ${err.message}`);
      }
    }
    queue = [...failed.values()];
  }
  return { current, failed };
}

export async function collect({ cfg, now = Date.now(), log = new Logger(F.log) } = {}) {
  cfg ||= readJSON(path.join(ROOT, 'config.json'));
  if (!cfg?.groupId) throw new Error('config.json is missing groupId');
  ensureDir(DATA);

  const nowISO = new Date(now).toISOString();
  const grace = cfg.tracking?.leaveGracePeriod ?? 2;
  const graceMs = (cfg.tracking?.leaveGraceMinutes ?? 60) * 60000;
  /**
   * A list can drop someone for a moment. Only believe it after enough checks in a row
   * AND enough time, because checks can be minutes or hours apart.
   */
  const settled = (rec, count, since) => {
    rec[since] ||= nowISO;
    rec[count] = Math.min((rec[count] || 0) + 1, grace); // stops growing, so waiting publishes nothing
    return rec[count] >= grace && now - Date.parse(rec[since]) >= graceMs;
  };
  const client = new RobloxClient(cfg.collection);

  log.log(`Checking group ${cfg.groupId}`);
  const group = await client.getGroup(cfg.groupId);
  if (!group) throw new Error(`Group ${cfg.groupId} not found (404)`);
  const roles = await client.getRoles(cfg.groupId);
  if (!roles.length) throw new Error('Group returned no roles');
  const nameOf = (id) => roles.find((r) => r.id === id)?.name ?? null;

  const state = new Map((await loadNDJSON(F.members)).map((m) => [m.id, m]));
  if (!state.size && fs.existsSync(F.snapshots)) {
    throw new Error('members.ndjson is empty but the group was tracked before; refusing to start over.');
  }
  const held = new Set([...state.values()].filter((m) => !m.left).map((m) => m.ri));

  const { current, failed } = await fetchRoster(client, cfg.groupId, roles, held, cfg.collection || {}, log);
  if (!current.size) throw new Error('Fetched an empty roster; refusing to overwrite state.');
  const complete = failed.size === 0;
  if (!complete) log.log(`WARNING: ${failed.size} role(s) unreadable. Nobody is marked as moved or gone because of them.`);

  /* ---- compare with what we knew ---------------------------------------- */

  const before = new Map([...state].map(([id, m]) => [id, JSON.stringify(m)]));
  const firstRun = state.size === 0;
  const events = [];

  // Every name change becomes a Discord post. The most ever seen in one check is 3, so
  // blank names, or a crowd renamed all at once, mean Roblox sent us something wrong.
  const renamed = [...current].filter(([id, live]) => live.u && state.has(id) && state.get(id).u !== live.u).length;
  const maxRenames = cfg.tracking?.maxRenamesPerCheck ?? Math.max(20, Math.round(state.size * 0.05));
  const trustNames = renamed <= maxRenames;
  if (!trustNames) log.log(`WARNING: ${renamed} different usernames at once. Not believed, the known names are kept.`);

  for (const [id, live] of current) {
    const rec = state.get(id);

    if (!rec) {
      if (!live.u) continue; // no name yet: they are added by a later check
      state.set(id, {
        id, u: live.u, d: live.d, r: live.rank, ri: live.roleId,
        fs: nowISO, since: nowISO, boot: firstRun,
        // Role ids, not ranks: "Member" and "Security Intern" share rank 1.
        h: [[nowISO, live.roleId]],
        miss: 0, left: null,
      });
      if (!firstRun) {
        events.push({ t: nowISO, type: 'join', id, u: live.u, to: live.rank, roleId: live.roleId, toName: nameOf(live.roleId) });
      }
      continue;
    }

    delete rec.ls; // written by older versions; it changed every line on every run
    rec.miss = 0;
    delete rec.missAt;
    if (live.u && trustNames) rec.d = live.d;
    if (live.u && trustNames && rec.u !== live.u) {
      (rec.names ||= []).push([nowISO, rec.u]);
      events.push({ t: nowISO, type: 'rename', id, u: live.u, from: rec.u });
      rec.u = live.u;
    }

    // Seen in the group, but in no specific role: almost always a list that failed
    // to load or shifted while we were paging through it. Keep the role we know
    // unless full reads keep saying the same thing.
    if (live.base && !rec.left && rec.ri !== live.roleId) {
      if (!complete) continue;
      if (!settled(rec, 'norole', 'noroleAt')) continue;
    }
    delete rec.norole;
    delete rec.noroleAt;

    if (rec.left) {
      events.push({ t: nowISO, type: 'rejoin', id, u: rec.u, to: live.rank, roleId: live.roleId, toName: nameOf(live.roleId) });
      rec.left = null;
    } else if (rec.ri !== live.roleId) {
      // The role they were in could not be read, so a lower one proves nothing.
      if (failed.has(rec.ri) && live.rank < rec.r) continue;
      events.push({
        t: nowISO,
        type: live.rank > rec.r ? 'promote' : live.rank < rec.r ? 'demote' : 'lateral',
        id, u: rec.u, from: rec.r, to: live.rank,
        fromRoleId: rec.ri, roleId: live.roleId, fromName: nameOf(rec.ri), toName: nameOf(live.roleId),
        heldDays: +((now - Date.parse(rec.since || rec.fs)) / 86400000).toFixed(3),
      });
    } else continue;

    rec.r = live.rank;
    rec.ri = live.roleId;
    rec.since = nowISO;
    rec.h.push([nowISO, live.roleId]);
  }

  // An incomplete read must never be mistaken for people leaving.
  if (complete) {
    for (const [id, rec] of state) {
      if (current.has(id) || rec.left) continue;
      delete rec.ls;
      if (!settled(rec, 'miss', 'missAt')) continue;
      delete rec.missAt;
      rec.left = nowISO;
      events.push({ t: nowISO, type: 'leave', id, u: rec.u, from: rec.r, fromRoleId: rec.ri, fromName: nameOf(rec.ri) });
    }
  }

  /* ---- write only what changed ------------------------------------------ */

  const changed = [...state].some(([id, m]) => before.get(id) !== JSON.stringify(m));
  if (changed) writeNDJSON(F.members, [...state.values()], { sortKey: 'id' });
  appendNDJSON(F.events, events);

  const snapshots = await loadNDJSON(F.snapshots);
  const lastSnapshot = snapshots[snapshots.length - 1];
  if (complete && (events.length || !lastSnapshot || now - Date.parse(lastSnapshot.t) >= SNAPSHOT_EVERY_MS)) {
    const byRole = Object.fromEntries(roles.map((r) => [r.id, 0]));
    for (const v of current.values()) byRole[v.roleId]++;
    appendNDJSON(F.snapshots, [{
      t: nowISO, memberCount: group.memberCount, tracked: current.size, byRole, complete, events: events.length,
    }]);
  }

  const lastStatus = readJSON(F.status);
  const heartbeatDue = !lastStatus
    || now - Date.parse(lastStatus.checkedAt) >= (cfg.tracking?.heartbeatMinutes ?? 55) * 60000
    || lastStatus.complete !== complete;
  const newPictures = await updateAvatars(F.avatars, [...state.keys()].sort((a, b) => a - b), now, cfg.collection, log);
  const publish = changed || heartbeatDue || newPictures;
  if (publish) {
    writeJSON(F.status, { checkedAt: nowISO, complete }, { pretty: true });
    writeJSON(F.roles, roles, { pretty: true });
    writeJSON(F.group, {
      id: group.id,
      name: group.name,
      description: group.description,
      memberCount: group.memberCount,
      owner: group.owner || null,
      url: cfg.groupUrl || `https://www.roblox.com/groups/${group.id}`,
    }, { pretty: true });
  }

  const tally = {};
  for (const e of events) tally[e.type] = (tally[e.type] || 0) + 1;
  log.log(`Done: ${current.size} people, ${events.length} changes `
    + `(${Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}), `
    + `${client.stats.requests} requests, ${client.stats.rateLimited} rate-limited`
    + `${publish ? '' : ', nothing to publish'}`);
  return { events, complete, publish };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const log = new Logger(F.log);
  try {
    await collect({ log });
  } catch (err) {
    log.log(`FATAL: ${err.stack || err.message}`);
    process.exitCode = 1;
  } finally {
    log.flush();
  }
}
