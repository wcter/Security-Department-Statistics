/**
 * Every number on the site is worked out here, from one list of member timelines.
 * No DOM access: the browser and the Node tests both import this file.
 *
 * A timeline is [[seconds, role], ...], oldest first, where role is an index into
 * the role list (0 = lowest rank), or one of the two markers below.
 */

export const GONE = -1;   // not in the group
export const HIDDEN = -2; // in the group, in a role the site leaves out

export const HOUR = 3600;
export const DAY = 24 * HOUR;

/** The payload is arrays to keep it small; give the fields names. */
export function decodeMembers(payload) {
  return payload.members.map(([id, username, displayName, preexisting, history, names]) => ({
    id,
    username,
    displayName: displayName || username,
    // Already in the group when tracking began, so their real join date is unknown.
    preexisting: !!preexisting,
    history,
    names: names || [],
  }));
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const at = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(at);
  const hi = Math.ceil(at);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
}

/** What someone is now: role, since when, and the facts the member list shows. */
export function describeMember(m, now) {
  const last = m.history[m.history.length - 1];
  const role = last[1];
  const present = role >= 0;
  let promotions = 0;
  let demotions = 0;
  let lastMove = null;
  let joined = m.history[0][0];
  m.history.forEach(([t, r], i) => {
    if (!i) return;
    const before = m.history[i - 1][1];
    if (before === GONE && r >= 0) joined = t;
    if (before < 0 || r < 0) return;
    if (r > before) promotions++; else demotions++;
    lastMove = t;
  });
  return {
    ...m,
    role: present ? role : lastRoleHeld(m),
    present,
    leftAt: role === GONE ? last[0] : null,
    roleSince: last[0],
    // True when we never saw them arrive in this role, so the wait is a minimum.
    roleSinceIsMinimum: m.preexisting && m.history.length === 1,
    timeInRole: present ? now - last[0] : null,
    joined,
    joinedIsMinimum: m.preexisting && joined === m.history[0][0],
    promotions,
    demotions,
    lastMove,
  };
}

function lastRoleHeld(m) {
  for (let i = m.history.length - 1; i >= 0; i--) if (m.history[i][1] >= 0) return m.history[i][1];
  return null;
}

/**
 * Was the move at `i` a reinstatement: dropped two or more ranks, then put straight
 * back to at least the old one? It says nothing about how long a promotion takes.
 */
export function isReinstated(history, i) {
  const [a, b, c] = [history[i - 2]?.[1], history[i - 1]?.[1], history[i]?.[1]];
  return a >= 0 && b >= 0 && a - b >= 2 && c >= a;
}

/** One entry per change, newest first. */
export function buildEvents(members) {
  const events = [];
  for (const m of members) {
    m.history.forEach(([t, role], i) => {
      const base = { t, id: m.id, member: m };
      if (i === 0) {
        if (!m.preexisting && role >= 0) events.push({ ...base, type: 'join', to: role });
        return;
      }
      const [since, before] = m.history[i - 1];
      if (before === HIDDEN || role === HIDDEN) return;
      if (role === GONE) events.push({ ...base, type: 'leave', from: before });
      else if (before === GONE) {
        const from = m.history[i - 2]?.[1];
        events.push({ ...base, type: 'rejoin', from: from >= 0 ? from : null, to: role, after: t - since });
      }
      else {
        events.push({
          ...base,
          type: role > before ? 'promote' : 'demote',
          from: before,
          to: role,
          after: t - since,
          back: isReinstated(m.history, i),
          afterIsMinimum: i === 1 && m.preexisting,
        });
      }
    });
    for (const [t, oldName] of m.names) {
      events.push({ t, id: m.id, member: m, type: 'rename', oldName });
    }
  }
  const order = { leave: 0, demote: 1, promote: 2, rejoin: 3, join: 4, rename: 5 };
  return events.sort((a, b) => b.t - a.t || order[a.type] - order[b.type]
    || a.member.username.localeCompare(b.member.username));
}

const KIND = { join: 'joined', rejoin: 'joined', leave: 'left', promote: 'promoted', demote: 'demoted' };

/** Totals for from <= t < to. Rejoining counts as joining. */
export function countChanges(events, from, to = Infinity) {
  const n = { joined: 0, left: 0, promoted: 0, demoted: 0 };
  for (const e of events) if (e.t >= from && e.t < to && KIND[e.type]) n[KIND[e.type]]++;
  return n;
}

/** People on the roster at each of the given times. */
export function headcountAt(members, times) {
  const deltas = [];
  for (const m of members) {
    let inside = false;
    for (const [t, role] of m.history) {
      const now = role >= 0;
      if (now !== inside) deltas.push([t, now ? 1 : -1]);
      inside = now;
    }
  }
  deltas.sort((a, b) => a[0] - b[0]);
  let i = 0;
  let n = 0;
  return times.map((t) => {
    while (i < deltas.length && deltas[i][0] <= t) n += deltas[i++][1];
    return n;
  });
}

/** People in each role at each of the given times: result[role][time]. */
export function rankSizesAt(members, roles, times) {
  const sizes = roles.map(() => new Array(times.length).fill(0));
  for (const m of members) {
    let at = -1;
    times.forEach((t, i) => {
      while (at + 1 < m.history.length && m.history[at + 1][0] <= t) at++;
      if (at >= 0 && m.history[at][1] >= 0) sizes[m.history[at][1]][i]++;
    });
  }
  return sizes;
}

/**
 * Who rose the most ranks since `from`, demotions subtracted. Someone who joined
 * during the period starts from the rank they joined at. Ties go to the quicker climb,
 * counted from the day they got the rank they started from. Getting an old rank back
 * is not a climb.
 */
export function buildClimbers(members, from) {
  const list = [];
  for (const m of members) {
    if (!m.present) continue;
    let start = null;
    let peak = -1; // highest rank before the period, in this stay
    m.history.forEach(([t, role], i) => {
      if (role === GONE) { start = null; peak = -1; } // left and came back: count from the return
      if (t < from) peak = Math.max(peak, role);
      if (role === GONE) return;
      if (role >= 0 && (t < from || start === null)) start = { t, role, unseen: i === 0 && m.preexisting };
    });
    if (m.role > Math.max(start.role, peak)) {
      list.push({
        member: m, from: start.role, to: m.role, ranks: m.role - start.role,
        took: m.roleSince - start.t, tookIsMinimum: start.unseen,
      });
    }
  }
  return list.sort((a, b) => b.ranks - a.ranks || a.took - b.took);
}

/** Totals for each calendar month, viewer's time, newest first. */
export function buildMonths(events, members, trackingSince, now) {
  const months = [];
  const d = new Date(now * 1000);
  for (let y = d.getFullYear(), m = d.getMonth(), to = Infinity; ; m--) {
    const start = new Date(y, m, 1).getTime() / 1000;
    const from = Math.max(start, trackingSince);
    months.push({
      from, partial: start < trackingSince, current: to === Infinity,
      ...countChanges(events, from, to), people: headcountAt(members, [to === Infinity ? now : to - 1])[0],
    });
    if (start <= trackingSince) return months;
    to = start;
  }
}

/** Midnight, viewer's time, `daysAgo` days before the day containing `t`. */
export function startOfDay(t, daysAgo = 0) {
  const d = new Date(t * 1000);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo).getTime() / 1000;
}

/**
 * The last `days` calendar days, today included, plus the same span before it.
 * `days` = 0 means everything since tracking began. `previous` is null when tracking
 * does not reach back far enough for a fair comparison.
 */
export function buildPeriod(days, now, trackingSince) {
  if (!days) {
    const total = Math.round((startOfDay(now) - startOfDay(trackingSince)) / DAY) + 1;
    return { days: total, from: trackingSince, to: now, previous: null };
  }
  const from = startOfDay(now, days - 1);
  const before = startOfDay(now, 2 * days - 1);
  return { days, from, to: now, previous: before >= trackingSince ? { from: before, to: from } : null };
}

/** Cut a period into bars of whole calendar days, the last one ending now. */
export function buildBins(period) {
  const size = period.days > 45 ? 7 : 1;
  const bins = [];
  for (let end = -1; end < period.days - 1; end += size) {
    const first = Math.min(end + size, period.days - 1);
    bins.unshift({ from: startOfDay(period.to, first), to: end < 0 ? period.to : startOfDay(period.to, end), days: first - end });
  }
  return bins;
}

/** Fewer promotions than this and "typical" would be a guess. */
export const MIN_SAMPLE = 5;

/**
 * For each role: how many hold it, how long promotion usually takes, and what became
 * of everyone we watched arrive in it. Spells already running when tracking began are
 * left out of the timings, because their real start is unknown.
 */
export function buildRankStats(members, roles, now, recentSince = now - 30 * DAY) {
  const stats = roles.map((role, index) => ({
    role, index, people: 0, waits: [], up: 0, down: 0, left: 0, still: 0, promotedRecently: 0,
  }));
  for (const m of members) {
    m.history.forEach(([t, role], i) => {
      if (role < 0) return;
      const s = stats[role];
      const next = m.history[i + 1];
      if (!next) s.people++;
      const promoted = next && next[1] > role;
      if (promoted && next[0] >= recentSince) s.promotedRecently++;
      if (i === 0 && m.preexisting) return;
      if (!next) s.still++;
      else if (next[1] === GONE) s.left++;
      else if (next[1] === HIDDEN) return;
      else if (promoted) { s.up++; if (!isReinstated(m.history, i + 1)) s.waits.push(next[0] - t); }
      else s.down++;
    });
  }
  return stats.map(({ waits, ...s }) => {
    waits.sort((a, b) => a - b);
    const enough = waits.length >= MIN_SAMPLE;
    return {
      ...s,
      seen: s.up + s.down + s.left + s.still,
      typicalWait: enough ? percentile(waits, 50) : null,
      quickWait: enough ? percentile(waits, 10) : null,
      slowWait: enough ? percentile(waits, 90) : null,
    };
  });
}

/** Whole percentages of the total that always add up to 100. */
export function shares(counts) {
  const total = counts.reduce((a, b) => a + b, 0);
  if (!total) return counts.map(() => 0);
  const exact = counts.map((n) => (n / total) * 100);
  const out = exact.map(Math.floor);
  const missing = 100 - out.reduce((a, b) => a + b, 0);
  exact.map((v, i) => [v - out[i], i]).sort((a, b) => b[0] - a[0]).slice(0, missing).forEach(([, i]) => { out[i]++; });
  return out;
}

const roleAt = (m, t) => {
  let role = GONE;
  for (const [since, r] of m.history) { if (since > t) break; role = r; }
  return role;
};

/** Nobody is a "new recruit" for longer than this. */
const PATH_DAYS = 180;
/** Ranks above the lowest that get their own share; the last one includes everything higher. */
export const PATH_RANKS = 4;

/**
 * Where recruits are, by days since they joined. Each count is [left, at the lowest rank,
 * one rank up, two up, three up, four or more up]. A day only counts people who joined at
 * least that long ago, so nobody is judged before their time, and the days stop where fewer
 * than a quarter of all recruits have got that far. Null when there are too few recruits.
 */
export function buildPaths(members, roles, now, fewest = 50) {
  const recruits = members.filter((m) => !m.preexisting && m.history[0][1] >= 0);
  const enough = Math.max(fewest, Math.ceil(recruits.length / 4));
  if (recruits.length < enough) return null;
  const starts = recruits.map((m) => m.history[0][0]).sort((a, b) => a - b);
  const last = Math.min(PATH_DAYS, Math.floor((now - starts[enough - 1]) / DAY));
  if (last < 7) return null;

  const lowest = roles.length > 1 && roles[0].name === 'No rank' ? 1 : 0;
  /** 0 = left, 1 = lowest rank, and up from there. Null = not known, or in a hidden role. */
  const place = (m, day) => {
    const t = m.history[0][0] + day * DAY;
    const role = t <= now ? roleAt(m, t) : HIDDEN;
    if (role === HIDDEN) return null;
    return role === GONE ? 0 : 1 + Math.min(PATH_RANKS, Math.max(0, role - lowest));
  };
  const on = (day) => {
    const counts = new Array(PATH_RANKS + 2).fill(0);
    for (const m of recruits) {
      const at = place(m, day);
      if (at !== null) counts[at]++;
    }
    return { day, counts, people: counts.reduce((a, b) => a + b, 0) };
  };

  const step = [1, 2, 3, 5].find((s) => last / s <= 45); // each goes into 30, so the labels land on a column
  const days = [];
  for (let day = 0; day <= last; day += step) days.push(on(day));
  // Of those still at the lowest rank after a month, how many were promoted in the two after it?
  const waited = last < 90 ? [] : recruits.filter((m) => place(m, 30) === 1 && place(m, 90) !== null);
  const promoted = waited.filter(({ history }) => history.some(([t, role]) => {
    const day = (t - history[0][0]) / DAY;
    return role > lowest && day > 30 && day <= 90;
  }));
  return {
    lowest, days,
    marks: [7, 30, 60, 90, 120, 180].filter((day) => day <= last).slice(-5).map(on),
    waited: { people: waited.length, promoted: promoted.length },
  };
}

/** The highest rank reached so far by everybody who joined at least `days` ago. */
export function buildReached(members, roles, now, days = 30) {
  const recruits = members.filter((m) => !m.preexisting && m.history[0][1] >= 0 && now - m.history[0][0] >= days * DAY);
  const best = new Array(roles.length).fill(0);
  for (const m of recruits) best[Math.max(...m.history.map(([, r]) => r))]++;
  let sum = 0;
  const reached = [];
  for (let i = roles.length - 1; i >= 0; i--) { sum += best[i]; reached[i] = sum; }
  return { total: recruits.length, days, reached };
}

/**
 * Who comes back after leaving. `within` gives, for each number of days, how many had returned
 * by then out of everyone who left at least that long ago, so a recent departure never counts
 * as gone for good. Roles the site leaves out are ignored on both sides.
 */
export function buildReturns(members, now, fewest = 50) {
  const gone = members.flatMap((member) => member.history.flatMap(([left, role], i) => {
    const from = member.history[i - 1]?.[1];
    const [back = null, to = null] = member.history[i + 1] ?? [];
    if (role !== GONE || !(from >= 0) || to === HIDDEN) return [];
    return [{ member, left, from, back, to, again: member.history.slice(i + 2).some(([, r]) => r === GONE) }];
  }));
  const returns = gone.filter((g) => g.back !== null)
    .sort((a, b) => b.back - a.back || a.member.username.localeCompare(b.member.username));
  const people = [...new Set(returns.map((r) => r.member))];
  const away = returns.map((r) => r.back - r.left).sort((a, b) => a - b);
  const settled = returns.filter((r) => r.back + 30 * DAY <= now);
  return {
    returns,
    people: people.length,
    here: people.filter((m) => m.history[m.history.length - 1][1] >= 0).length,
    typicalAway: away.length >= MIN_SAMPLE ? percentile(away, 50) : null,
    monthLater: { people: settled.length, left: settled.filter((r) => roleAt(r.member, r.back + 30 * DAY) === GONE).length },
    within: [7, 30, 60, 90, 120, 180].map((days) => {
      const long = gone.filter((g) => g.left + days * DAY <= now);
      return { days, left: long.length, back: long.filter((g) => g.back !== null && g.back - g.left <= days * DAY).length };
    }).filter((w) => w.left >= fewest),
  };
}

/**
 * How each month's recruits turned out, newest month first. "Promoted" means at least
 * once; the typical wait is for their first promotion.
 */
export function buildCohorts(members) {
  const months = new Map();
  for (const m of members) {
    const [t, first] = m.history[0];
    if (m.preexisting || first < 0) continue;
    const d = new Date(t * 1000);
    const key = new Date(d.getFullYear(), d.getMonth(), 1).getTime() / 1000;
    if (!months.has(key)) months.set(key, { from: key, joined: 0, here: 0, promoted: 0, waits: [], best: 0 });
    const c = months.get(key);
    c.joined++;
    if (m.history[m.history.length - 1][1] !== GONE) c.here++;
    const up = m.history.find(([, r]) => r > first);
    if (up) { c.promoted++; c.waits.push(up[0] - t); }
    c.best = Math.max(c.best, ...m.history.map(([, r]) => r));
  }
  return [...months.values()].sort((a, b) => b.from - a.from).map(({ waits, ...c }) => ({
    ...c, wait: waits.length >= MIN_SAMPLE ? percentile(waits.sort((a, b) => a - b), 50) : null,
  }));
}
