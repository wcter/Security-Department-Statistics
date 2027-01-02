/** Cleaning, visibility and the numbers on the site. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildPayloads } from '../scripts/build.mjs';
import { buildVisibility, cleanTimeline, GONE } from '../scripts/lib/timeline.mjs';
import * as model from '../docs/assets/js/model.js';

const ROLES = [
  { id: 100, name: 'Member', rank: 1, isBase: true },
  { id: 101, name: 'Security Intern', rank: 1 },
  { id: 120, name: 'Security Cadet', rank: 20 },
  { id: 140, name: 'Security Guard', rank: 40 },
  { id: 180, name: 'Chief of Security', rank: 180 },
  { id: 185, name: '--------------------', rank: 185 },
  { id: 252, name: 'O5 Council', rank: 252 },
  { id: 253, name: 'Overseer', rank: 253 },
  { id: 255, name: 'The Administrator', rank: 255 },
];
const MEMBER = 100, INTERN = 101, CADET = 120, GUARD = 140, CHIEF = 180, DIVIDER = 185, O5 = 252, OVERSEER = 253, ADMIN = 255;
const WCTER = 42;
const cfg = { roster: { hideFromRank: 252, hideDividerRoles: true, alwaysShow: [{ id: WCTER }] } };
const vis = buildVisibility(ROLES, cfg.roster);

const T0 = 1_800_000_000;
const at = (d) => new Date((T0 + d * 86400) * 1000).toISOString();
const person = (id, ...h) => ({ id, u: `u${id}`, d: `u${id}`, h: h.map(([d, r]) => [at(d), r]), left: null });
const clean = (m, leaves = []) => cleanTimeline(m, leaves.map(at), vis)?.map(([t, r]) => [(t - T0) / 86400, r]) ?? null;

test('council, administrator and divider accounts are left out, wcter is not', () => {
  assert.equal(clean(person(1, [0, O5])), null);
  assert.equal(clean(person(2, [0, OVERSEER], [1, O5], [2, OVERSEER])), null);
  assert.equal(clean(person(3, [0, ADMIN])), null);
  assert.equal(clean(person(4, [0, DIVIDER], [5, MEMBER], [6, DIVIDER])), null);
  assert.deepEqual(clean(person(WCTER, [0, CHIEF], [50, OVERSEER])), [[0, CHIEF], [50, OVERSEER]]);
});

test('fake "demoted to Member" spells disappear', () => {
  assert.deepEqual(clean(person(WCTER, [0, OVERSEER], [5, MEMBER], [5.5, OVERSEER], [9, MEMBER], [11, OVERSEER])), [[0, OVERSEER]]);
  assert.deepEqual(clean(person(5, [0, CADET], [5, MEMBER], [5.5, GUARD])), [[0, CADET], [5.5, GUARD]]);
});

test('a join first seen as Member keeps its time and gains the real role', () => {
  assert.deepEqual(clean(person(5, [3, MEMBER], [3.3, INTERN])), [[3, INTERN]]);
});

test('constant flipping between two roles settles on the higher one', () => {
  const flips = [[0, CADET], [10, INTERN], [17, GUARD], [17.3, INTERN], [24, GUARD], [24.3, INTERN], [30, GUARD]];
  assert.deepEqual(clean(person(5, ...flips)), [[0, CADET], [10, GUARD]]);
  assert.deepEqual(clean(person(5, ...flips, [90, INTERN])), [[0, CADET], [10, GUARD], [90, INTERN]], 'a real demotion afterwards shows');
  assert.deepEqual(clean(person(5, ...flips, [90, CADET])), [[0, CADET], [10, GUARD], [90, CADET]]);
});

test('real demotions, departures and returns survive', () => {
  assert.deepEqual(clean(person(5, [0, GUARD], [10, INTERN], [14, GUARD])), [[0, GUARD], [10, INTERN], [14, GUARD]]);
  assert.deepEqual(clean(person(5, [0, GUARD], [30, INTERN]), [20]), [[0, GUARD], [20, GONE], [30, INTERN]]);
});

test('a wrong reading of a few hours disappears, a short visit does not', () => {
  assert.deepEqual(clean(person(5, [0, CADET], [10, INTERN], [10.5, CADET])), [[0, CADET]]);
  assert.deepEqual(clean(person(5, [0, CADET], [5.4, CADET]), [5]), [[0, CADET]]);
  assert.deepEqual(clean(person(5, [0, CADET], [6, CADET]), [5, 6.5]), [[0, CADET], [5, GONE], [6, CADET], [6.5, GONE]]);
});

test('counts, headcount and rank stats agree with the timelines', () => {
  const members = [
    { ...person(1, [0, GUARD]), boot: true },
    person(2, [1, INTERN], [4, CADET]),
    { ...person(3, [2, INTERN]), left: at(6) },
    person(8, [2, O5]),
  ];
  const { members: rows, status } = buildPayloads({
    cfg, group: null, roles: ROLES, members, status: { checkedAt: at(40), complete: true },
    events: [{ type: 'leave', id: 3, t: at(6) }], snapshots: [{ t: at(0) }],
  });
  assert.equal(status.hiddenPeople, 1);
  assert.ok(!status.roles.some((r) => /O5|Admin|Overseer|---|No rank/.test(r.name)));

  const people = model.decodeMembers({ members: rows });
  const now = status.checkedAt;
  const events = model.buildEvents(people);
  assert.deepEqual(events.map((e) => e.type), ['leave', 'promote', 'join', 'join']);
  assert.deepEqual(model.countChanges(events, T0), { joined: 2, left: 1, promoted: 1, demoted: 0 });
  assert.deepEqual(model.headcountAt(people, [T0, T0 + 3 * 86400, now]), [1, 3, 2]);
  assert.deepEqual(model.buildRankStats(people, status.roles, now).map((s) => s.people), [0, 1, 1, 0]);
  assert.deepEqual(model.rankSizesAt(people, status.roles, [T0, T0 + 3 * 86400, now]), [[0, 2, 0], [0, 0, 1], [1, 1, 1], [0, 0, 0]]);
  const described = people.map((m) => model.describeMember(m, now));
  const months = model.buildMonths(events, described, T0, now);
  assert.equal(months[0].people, described.filter((m) => m.present).length);
  for (const key of ['joined', 'left', 'promoted', 'demoted']) {
    assert.equal(months.reduce((sum, m) => sum + m[key], 0), model.countChanges(events, T0)[key], key);
  }
  assert.deepEqual(model.buildReached(people, status.roles, now), { total: 2, days: 30, reached: [2, 1, 0, 0] });
});

/** One of every kind of history, in days, with the answers below worked out by hand. */
const SAMPLE = model.decodeMembers({
  members: [
    [1, 'a', 'Al', 1, [[0, 2]]], // never moved
    [2, 'b', 0, 1, [[0, 1], [10, 3], [20, 0], [30, 3]]], // up, down three, put back
    [3, 'c', 0, 0, [[5, 0], [35, 1], [95, 2]]], // two promotions, the first after exactly 30 days
    [4, 'd', 0, 0, [[6, 0], [8, model.GONE], [50, 0]]], // left and came back
    [5, 'e', 0, 0, [[7, 0], [40, model.HIDDEN]]], // moved to a role the site leaves out
    [6, 'f', 0, 1, [[0, 1], [12, model.GONE], [14, 1]]],
    [7, 'g', 0, 0, [[90, 0]]],
    [8, 'h', 0, 0, [[60, 0], [70, 1], [72, model.GONE]]],
    [9, 'i', 0, 0, [[70, 0]]],
  ].map(([id, u, d, pre, h]) => [id, u, d, pre, h.map(([t, r]) => [t * 86400, r])]),
});
const days = (t) => (t === null ? null : t / 86400);

test('what is said about each person', () => {
  const facts = SAMPLE.map((m) => model.describeMember(m, 100 * 86400)).map((m) => [
    m.displayName, m.role, m.present, days(m.leftAt), days(m.roleSince), m.roleSinceIsMinimum, days(m.timeInRole),
    days(m.joined), m.joinedIsMinimum, m.promotions, m.demotions, days(m.lastMove),
  ]);
  assert.deepEqual(facts, [
    ['Al', 2, true, null, 0, true, 100, 0, true, 0, 0, null],
    ['b', 3, true, null, 30, false, 70, 0, true, 2, 1, 30],
    ['c', 2, true, null, 95, false, 5, 5, false, 2, 0, 95],
    ['d', 0, true, null, 50, false, 50, 50, false, 0, 0, null],
    ['e', 0, false, null, 40, false, null, 7, false, 0, 0, null],
    ['f', 1, true, null, 14, false, 86, 14, false, 0, 0, null],
    ['g', 0, true, null, 90, false, 10, 90, false, 0, 0, null],
    ['h', 1, false, 72, 72, false, null, 60, false, 1, 0, 70],
    ['i', 0, true, null, 70, false, 30, 70, false, 0, 0, null],
  ]);
});

test('the list of changes', () => {
  const list = model.buildEvents(SAMPLE);
  assert.deepEqual(list.map((e) => [
    days(e.t), e.type, e.member.username, ...(e.after ? [days(e.after)] : []), ...(e.back ? ['back'] : []), ...(e.afterIsMinimum ? ['at least'] : []),
  ].join(' ')), [
    '95 promote c 60', '90 join g', '72 leave h', '70 promote h 10', '70 join i', '60 join h', '50 rejoin d 42', '35 promote c 30',
    '30 promote b 10 back', '20 demote b 10', '14 rejoin f 2', '12 leave f', '10 promote b 10 at least', '8 leave d', '7 join e', '6 join d', '5 join c',
  ]);
  assert.deepEqual(model.countChanges(list, 35 * 86400, 95 * 86400), { joined: 4, left: 1, promoted: 2, demoted: 0 });
  assert.deepEqual(model.headcountAt(SAMPLE, [0, 8, 40, 100].map((d) => d * 86400)), [3, 5, 4, 7]);
});

test('rank and recruit figures', () => {
  const roles = ['w', 'x', 'y', 'z'];
  const stats = model.buildRankStats(SAMPLE, roles, 100 * 86400);
  assert.deepEqual(stats.map((s) => [s.people, s.up, s.down, s.left, s.still, s.promotedRecently, s.seen, s.typicalWait]), [
    [3, 3, 0, 1, 3, 1, 7, null], [1, 1, 0, 1, 1, 1, 3, null], [2, 0, 0, 0, 1, 0, 1, null], [1, 0, 1, 0, 1, 0, 2, null],
  ]);
  assert.deepEqual(model.buildReached(SAMPLE, roles, 100 * 86400), { total: 5, days: 30, reached: [5, 2, 1, 0] });

  const waited = [50, 10, 40, 20, 30].map((d) => ({ preexisting: false, history: [[0, 0], [d * 86400, 1]] }));
  const [s] = model.buildRankStats(waited, roles, 100 * 86400);
  assert.deepEqual([s.typicalWait, s.quickWait, s.slowWait].map((t) => Math.round(days(t) * 10) / 10), [30, 14, 46]);
  assert.equal(model.buildRankStats(waited.slice(1), roles, 100 * 86400)[0].typicalWait, null, 'four are too few');
  assert.equal(days(model.buildCohorts(waited)[0].wait), 30);
});

test('where recruits are, by days since they joined', () => {
  const roles = ['w', 'x', 'y', 'z'].map((name) => ({ name }));
  const paths = model.buildPaths(SAMPLE, roles, 100 * 86400, 2);
  assert.equal(paths.lowest, 0);
  assert.deepEqual(paths.days.map((d) => d.day), Array.from({ length: 32 }, (_, i) => i * 3), 'up to day 94, in steps that leave room');
  // [left, lowest rank, one up, two up, three up, four or more up]
  const on = Object.fromEntries([...paths.days, ...paths.marks].map((d) => [d.day, [d.people, ...d.counts].join(' ')]));
  assert.equal(on[0], '6 0 6 0 0 0 0', 'nobody who was here before tracking began');
  assert.equal(on[3], '6 1 5 0 0 0 0', 'd left');
  assert.equal(on[12], '5 2 3 0 0 0 0', 'g joined too recently, h left after exactly 12 days');
  assert.equal(on[30], '5 2 2 1 0 0 0', 'c was promoted after exactly 30 days, i joined exactly 30 days ago');
  assert.equal(on[33], '3 2 0 1 0 0 0', 'e is in a role the site leaves out');
  assert.equal(on[45], '2 0 1 1 0 0 0', 'd came back');
  assert.equal(on[90], '2 0 1 0 1 0 0', 'c went up again');
  assert.deepEqual(paths.marks.map((d) => d.day), [7, 30, 60, 90]);
  assert.deepEqual(paths.waited, { people: 0, promoted: 0 }, 'c moved on day 30, e cannot be followed to day 90');

  assert.equal(model.buildPaths(SAMPLE, roles, 100 * 86400), null, 'six are too few');
  assert.equal(model.buildPaths(SAMPLE, roles, 66 * 86400, 4), null, 'four joined, but not all of them a week ago');
  assert.equal(model.buildPaths([], [], 100 * 86400), null);

  const ladder = ['No rank', 'Intern', 'Cadet', 'Agent', 'Guard', 'Sentry', 'Major'].map((name) => ({ name }));
  /** People as [day they joined, [days later, role], ...], all of them with no rank at first. */
  const group = (now, ...people) => model.buildPaths(people.map(([joined, ...moves]) => ({
    preexisting: false, history: [[0, 0], ...moves].map(([day, role]) => [(joined + day) * 86400, role]),
  })), ladder, now * 86400, 1);

  const late = group(
    100,
    [0, [1, 1], [50, 2]],
    [0, [1, 1], [40, 2], [80, 1]], // put back since
    [0, [1, 1], [40, 2], [80, model.GONE]], // gone since
    [3, [1, 1], [30.5, 2]], // just after the first 30 days
    [10, [1, 1], [90, 2]], // on the last day, having joined exactly 90 days ago
    [0, [1, 1], [90.5, 2]], // no: too late
    [0, [1, 1]], // no: still waiting
    [0, [40, 1]], // no: from no rank to the lowest is not a promotion
    [0, [1, 1], [30, 2]], // left out: promoted within 30 days
    [11, [1, 1], [50, 2]], // left out: joined 89 days ago
  );
  assert.equal(late.lowest, 1);
  assert.deepEqual(late.waited, { people: 8, promoted: 5 });
  assert.deepEqual([group(90, [0, [50, 2]]).waited, group(89.9, [0, [50, 2]]).waited].map((w) => w.people), [1, 0]);

  const old = group(400, [0, [10, 4], [20, 5], [30, 6]], [0, [10, 3]]);
  assert.deepEqual(old.marks.map((d) => [d.day, ...d.counts]), [30, 60, 90, 120, 180].map((day) => [day, 0, 0, 0, 1, 0, 1]), 'five at most');
  assert.deepEqual([old.days.length, old.days[1].day, old.days.at(-1).day], [37, 5, 180]);

  // It stops where only a quarter have got that far: here the third of nine, who joined on day 20.
  assert.equal(group(100, ...[0, 10, 20, 30, 40, 50, 60, 70, 80].map((day) => [day])).days.at(-1).day, 80);
  assert.equal(group(10.5, [0]).days.at(-1).day, 10, 'whole days only');
  const crowd = (n) => model.buildPaths(Array.from({ length: n }, () => ({ preexisting: false, history: [[0, 0]] })), ladder, 30 * 86400);
  assert.deepEqual([crowd(49), crowd(50)?.days.at(-1)], [null, { day: 30, counts: [0, 50, 0, 0, 0, 0], people: 50 }]);

  for (const [now, step] of [[7, 1], [45, 1], [46, 2], [90, 2], [91, 3], [135, 3], [136, 5], [179, 5]]) {
    const days = group(now, [0]).days.map((d) => d.day);
    assert.deepEqual([days[1], days.length], [step, Math.floor(now / step) + 1], `${now} days`);
    assert.ok([30, 60, 90, 120, 150].filter((d) => d <= now).every((d) => days.includes(d)), `${now} days: the labelled ones are there`);
  }
});

test('who comes back after leaving', () => {
  const short = ({ returns, ...rest }) => ({ ...rest, returns: returns.map((r) => [r.member.username, days(r.left), r.from, days(r.back), r.to, r.again].join(' ')) });
  assert.deepEqual(short(model.buildReturns(SAMPLE, 100 * 86400, 1)), {
    people: 2, here: 2, typicalAway: null, monthLater: { people: 2, left: 0 },
    // d left on day 8 and was gone for 42 days, f on day 12 for 2, h on day 72 for good
    within: [{ days: 7, left: 3, back: 1 }, { days: 30, left: 2, back: 1 }, { days: 60, left: 2, back: 2 }, { days: 90, left: 1, back: 1 }],
    returns: ['d 8 0 50 0 false', 'f 12 1 14 1 false'],
  });
  assert.deepEqual(model.buildReturns(SAMPLE, 100 * 86400).within, [], 'three are too few for percentages');
  assert.deepEqual(model.buildReturns([], 100 * 86400, 0).returns, []);

  const { GONE, HIDDEN } = model;
  const group = (...people) => people.map((moves, i) => ({
    username: `u${i}`, preexisting: false, history: moves.map(([day, role]) => [day * 86400, role]),
  }));
  const found = model.buildReturns(group(
    [[0, 2], [10, GONE], [17, 0], [47, GONE]], // back after exactly 7 days, gone again after exactly 30
    [[0, 0], [20, GONE], [27.5, 0], [60, GONE], [61, 1]], // back after 7.5 days, and a second time after 1
    [[0, 1], [5, GONE], [6, HIDDEN]], // came back to a role the site leaves out
    [[0, HIDDEN], [5, GONE], [6, 0]], // left from one
    [[0, 0], [93, GONE]], // left exactly 7 days ago
    [[0, 0], [50, GONE], [70, 0], [100, GONE]], // back for exactly 30 days
    [[0, 0], [50, GONE], [70.5, 0], [75, 1]], // back for 29.5 days so far
    [[0, 3], [1, 4]], // never left
  ), 100 * 86400, 1);
  assert.deepEqual(short(found), {
    people: 4, here: 2, typicalAway: 7.5 * 86400, monthLater: { people: 4, left: 2 },
    within: [{ days: 7, left: 7, back: 2 }, { days: 30, left: 6, back: 5 }, { days: 60, left: 2, back: 2 }, { days: 90, left: 1, back: 1 }],
    returns: ['u6 50 0 70.5 0 false', 'u5 50 0 70 0 true', 'u1 60 0 61 1 false', 'u1 20 0 27.5 0 true', 'u0 10 2 17 0 true'],
  });
  // Everybody left on day 10, came back on day 20 and left again half a day after the first 30.
  const crowd = (n) => model.buildReturns(group(...Array(n).fill([[0, 0], [10, GONE], [20, 0], [50.5, GONE]])), 190 * 86400);
  assert.deepEqual([50, 49].map((n) => crowd(n).within.map((w) => w.days)), [[7, 30, 60, 90, 120, 180], [7, 30, 60, 90, 120]]);
  assert.deepEqual(crowd(50).monthLater, { people: 50, left: 0 });
  assert.deepEqual(model.buildEvents(group([[0, 2], [10, GONE], [17, 0]], [[0, HIDDEN], [5, GONE], [6, 1]]).map((m) => ({ ...m, names: [] })))
    .filter((e) => e.type === 'rejoin').map((e) => [e.from, e.to, days(e.after)]), [[2, 0, 7], [null, 1, 1]]);
});

test('shares are whole numbers that add up to 100', () => {
  assert.deepEqual(model.shares([1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(model.shares([86, 306, 115, 76, 47, 12]), [13, 48, 18, 12, 7, 2]);
  assert.deepEqual(model.shares([0, 0]), [0, 0]);
  assert.deepEqual(model.shares([1, 499]), [0, 100]);
  for (let n = 1; n < 300; n++) {
    const counts = [n % 7, n, (n * 13) % 50, (n * 31) % 11, 1];
    const total = counts.reduce((a, b) => a + b, 0);
    const out = model.shares(counts);
    assert.equal(out.reduce((a, b) => a + b, 0), 100);
    out.forEach((v, i) => assert.ok(Number.isInteger(v) && Math.abs(v - (counts[i] / total) * 100) < 1));
  }
});

test('months and periods start and end at midnight, viewer\'s time', () => {
  const on = (month, day, hour = 0) => new Date(2027, month, day, hour).getTime() / 1000;
  const people = [[[on(1, 10), 0], [on(2, 1), 1]], [[on(1, 10), 0], [on(2, 1), model.GONE]]]
    .map((history, id) => ({ id, username: `u${id}`, preexisting: false, history, names: [] }));
  const months = (since) => model.buildMonths(model.buildEvents(people), people, since, on(2, 15));
  assert.deepEqual(months(on(1, 1)), [
    { from: on(2, 1), partial: false, current: true, joined: 0, left: 1, promoted: 1, demoted: 0, people: 1 },
    { from: on(1, 1), partial: false, current: false, joined: 2, left: 0, promoted: 0, demoted: 0, people: 2 },
  ]);
  assert.deepEqual(months(on(1, 3, 10)).map((m) => [m.from, m.partial]), [[on(2, 1), false], [on(1, 3, 10), true]]);

  assert.equal(model.buildPeriod(0, on(1, 5, 9), on(1, 3, 10)).days, 3);
  const now = on(2, 15, 9);
  assert.deepEqual(model.buildPeriod(7, now, on(2, 2)), { days: 7, from: on(2, 9), to: now, previous: { from: on(2, 2), to: on(2, 9) } });
  assert.equal(model.buildPeriod(7, now, on(2, 2) + 1).previous, null);
  assert.deepEqual([45, 46].map((n) => model.buildBins({ days: n, to: now }).length), [45, 7], 'days, then weeks');
});

test('climbers count net ranks gained within the period', () => {
  const person = (id, preexisting, history) => model.describeMember({ id, username: `u${id}`, displayName: '', preexisting, history, names: [] }, 1000);
  const climbers = model.buildClimbers([
    person(1, true, [[0, 1], [50, 2], [200, 3], [300, 5]]), // 2 to 5 since t=100
    person(2, false, [[150, 0], [200, 2], [300, 1]]), // joined inside: 0 to 1
    person(3, true, [[0, 4]]), // never moved
    person(4, true, [[0, 0], [200, 4], [300, model.GONE]]), // left
    person(5, true, [[0, 3], [200, model.GONE], [300, 0], [400, 1]]), // came back lower
    person(6, true, [[0, 4], [200, 3]]), // demoted
    person(7, true, [[0, 4], [50, 0], [200, 4]]), // got an old rank back
    person(8, true, [[0, 1], [200, 2]]), // had the first rank for longer than we know
    person(9, false, [[150, model.HIDDEN], [200, 1], [360, 2]]),
  ], 100);
  assert.deepEqual(climbers.map((c) => [c.member.id, c.from, c.to, c.ranks, c.took, c.tookIsMinimum]), [
    [1, 2, 5, 3, 250, false], [5, 0, 1, 1, 100, false], [2, 0, 1, 1, 150, false], [9, 1, 2, 1, 160, false], [8, 1, 2, 1, 200, true],
  ]);
});

test('getting an old rank back is told apart from an ordinary promotion', () => {
  const m = { id: 1, username: 'u', displayName: '', preexisting: true, history: [[0, 4], [50, 0], [200, 4], [300, 5]], names: [] };
  assert.deepEqual(model.buildEvents([m]).map((e) => [e.type, e.back]), [['promote', false], ['promote', true], ['demote', false]]);
  const oneStep = { ...m, history: [[0, 4], [50, 3], [200, 4]] };
  assert.equal(model.buildEvents([oneStep])[0].back, false);
});

test('recruits are grouped by the month they joined', () => {
  const at = (month, day) => new Date(2027, month, day).getTime() / 1000;
  const person = (history, preexisting = false) => ({ preexisting, history });
  assert.deepEqual(model.buildCohorts([
    person([[at(0, 5), 0], [at(1, 5), 2]]),
    person([[at(0, 31), 0], [at(1, 5), model.GONE]]),
    person([[at(1, 1), 1]]),
    person([[at(0, 1), 3]], true),
  ]).map(({ from, ...c }) => c), [
    { joined: 1, here: 1, promoted: 0, best: 1, wait: null },
    { joined: 2, here: 1, promoted: 1, best: 2, wait: null },
  ]);
});

test('bars cover the period exactly, so they add up to the totals', () => {
  const now = Date.UTC(2026, 11, 23, 22) / 1000;
  for (const days of [7, 30, 90, 0]) {
    const period = model.buildPeriod(days, now, now - 140 * 86400);
    const bins = model.buildBins(period);
    assert.equal(bins[bins.length - 1].to, now);
    assert.ok(bins[0].from <= period.from);
    bins.forEach((b, i) => i && assert.equal(b.from, bins[i - 1].to));
    assert.equal(bins.reduce((n, b) => n + b.days, 0), period.days);
  }
  assert.ok(model.buildPeriod(30, now, now - 140 * 86400).previous);
  assert.equal(model.buildPeriod(90, now, now - 140 * 86400).previous, null);
});

test('the real data has no council, no divider, and keeps wcter at their real role', () => {
  const read = (f) => fs.readFileSync(new URL(`../data/${f}`, import.meta.url), 'utf8');
  const lines = (f) => read(f).trim().split('\n').map((l) => JSON.parse(l));
  const realCfg = JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
  const members = lines('members.ndjson');
  const roles = JSON.parse(read('roles.json'));
  const out = buildPayloads({
    cfg: realCfg, group: null, roles, members, status: null, events: lines('events.ndjson'), snapshots: lines('snapshots.ndjson'),
  });
  const shown = new Set(out.members.map((m) => m[0]));
  const rankOf = new Map(roles.map((r) => [r.id, r.rank]));
  const leaked = members.filter((m) => rankOf.get(m.ri) >= 252 && shown.has(m.id)).map((m) => m.u);
  assert.deepEqual(leaked, ['wcter'].filter((u) => leaked.includes(u)));
  assert.ok(!out.status.roles.some((r) => /O5|Chairman|Administrator|^-+$/.test(r.name)));
  const raw = members.find((m) => m.u === 'wcter');
  const wcter = model.describeMember(model.decodeMembers(out).find((m) => m.id === raw.id), out.status.checkedAt);
  assert.equal(out.status.roles[wcter.role].name, roles.find((r) => r.id === raw.ri).name);
});
