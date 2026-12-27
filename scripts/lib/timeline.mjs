/**
 * Turns the raw log in data/ into one trustworthy timeline per member.
 *
 * The raw log is never edited. It contains mistakes made by earlier versions of
 * the collector, and they are filtered out here, every time the site is built:
 *
 *  - When Roblox rate-limited a role lookup, everyone in that role was logged as
 *    "demoted to Member" and then "promoted" back a few hours later.
 *  - People who hold two roles at once flipped between them at random.
 *
 * This is also the only place that decides who is on the site at all.
 */

const HOUR = 3600;
const DAY = 24 * HOUR;

/** Holding only the base "Member" role for less than this is not a real move. */
const BASE_ROLE_NOISE = 7 * DAY;
/** Leaving a role and being back in it within this is a bad reading, not a move. */
const BLIP = DAY;
/** This many back-and-forth entries between two roles means they hold both. */
const FLIP_FLOP = 6;

/** Entry value meaning "not in the group". */
export const GONE = null;
/** Entry value meaning "in the group, but in a role the site does not show". */
export const HIDDEN = 'hidden';

const seconds = (t) => Math.round((typeof t === 'number' ? t : Date.parse(t)) / 1000);

/** Punctuation-only roles such as "--------------------" are visual spacers. */
export function isDividerRole(name) {
  const n = String(name || '').trim();
  return n.length > 0 && !/[\p{L}\p{N}]/u.test(n);
}

/** Decides which roles and people appear on the site. */
export function buildVisibility(roles, roster = {}) {
  const byId = new Map(roles.map((r) => [r.id, r]));
  const always = new Set((roster.alwaysShow || []).map((p) => p.id));

  const roleHidden = (roleId) => {
    const role = byId.get(roleId);
    if (!role) return false;
    if (roster.hideFromRank != null && role.rank >= roster.hideFromRank) return true;
    return roster.hideDividerRoles !== false && isDividerRole(role.name);
  };

  return {
    byId,
    baseIds: new Set(roles.filter((r) => r.isBase).map((r) => r.id)),
    roleHidden,
    isHidden: (memberId, roleId) => !always.has(memberId) && roleHidden(roleId),
  };
}

/** Merge neighbouring entries that say the same thing. */
function squash(entries) {
  return entries.filter((e, i) => i === 0 || e[1] !== entries[i - 1][1]);
}

/** Drop short spells in the base role, carrying the surrounding role across. */
function dropBaseRoleNoise(entries, baseIds) {
  const out = [];
  let startedAt = null; // a join whose real role we only learned later
  entries.forEach(([t, role], i) => {
    const next = entries[i + 1];
    if (baseIds.has(role) && next && next[0] - t < BASE_ROLE_NOISE) {
      const before = out[out.length - 1];
      if (!before || before[1] === GONE) startedAt ??= t;
      return;
    }
    out.push([role === GONE ? t : startedAt ?? t, role]);
    startedAt = null;
  });
  return squash(out);
}

/**
 * A run of A,B,A,B,A,B is one person holding both roles. Keep the higher one, but the
 * very last entry is what they hold now, so that one always counts.
 */
function settleDualRoles(entries, rankOf) {
  const out = [];
  let i = 0;
  while (i < entries.length) {
    let end = i + 1;
    const pair = [entries[i][1], entries[i + 1]?.[1]];
    if (pair[0] != null && pair[1] != null) {
      while (end < entries.length && entries[end][1] === pair[(end - i) % 2]) end++;
    }
    if (end - i >= FLIP_FLOP) {
      out.push([entries[i][0], rankOf(pair[0]) >= rankOf(pair[1]) ? pair[0] : pair[1]]);
      if (end === entries.length) out.push(entries[end - 1]);
      i = end;
    } else {
      out.push(entries[i]);
      i++;
    }
  }
  return squash(out);
}

/** Role -> something else -> same role within a day: a bad reading. */
function dropBlips(entries) {
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const before = out[out.length - 1];
    const after = entries[i + 1];
    if (before && after && before[1] !== GONE && before[1] === after[1] && after[0] - entries[i][0] < BLIP) {
      i++; // skip the blip and the return from it
      continue;
    }
    out.push(entries[i]);
  }
  return squash(out);
}

/**
 * @returns {Array|null} [[seconds, roleId | GONE | HIDDEN], ...] oldest first, or
 *   null when the person should not be on the site at all.
 */
export function cleanTimeline(member, leaves, vis) {
  const rankOf = (id) => vis.byId.get(id)?.rank ?? 0;

  let entries = [
    ...(member.h || []).map(([t, role]) => [seconds(t), role]),
    ...leaves.map((t) => [seconds(t), GONE]),
  ].sort((a, b) => a[0] - b[0]);

  entries = dropBaseRoleNoise(squash(entries), vis.baseIds);
  entries = settleDualRoles(entries, rankOf);
  entries = dropBlips(entries);

  entries = squash(entries.map(([t, role]) => (
    role !== GONE && vis.isHidden(member.id, role) ? [t, HIDDEN] : [t, role]
  )));

  while (entries.length && entries[0][1] === GONE) entries.shift();

  return entries.some(([, role]) => role !== GONE && role !== HIDDEN) ? entries : null;
}

/** Leave times are only recorded in the event log, so index them by member. */
export function leavesByMember(events) {
  const map = new Map();
  for (const e of events) {
    if (e.type !== 'leave') continue;
    if (!map.has(e.id)) map.set(e.id, []);
    map.get(e.id).push(e.t);
  }
  return map;
}
