import {
  DAY, HOUR, decodeMembers, describeMember, buildEvents, countChanges, headcountAt, rankSizesAt,
  buildPeriod, buildBins, buildRankStats, buildPaths, buildReached, buildReturns, buildClimbers, buildMonths, buildCohorts, shares, startOfDay, PATH_RANKS,
} from './model.js';
import { lineChart, columnChart, shareChart, clearCharts } from './charts.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const num = (n) => Number(n).toLocaleString();
const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const pct = (n, of) => (of ? Math.round((n / of) * 100) : 0);

/* ------------------------------------------------------------- formatting */

const dateFmt = (opts) => {
  const f = new Intl.DateTimeFormat(undefined, opts);
  return (t) => f.format(t * 1000);
};
const shortDate = dateFmt({ month: 'short', day: 'numeric' });
const fullDate = dateFmt({ month: 'short', day: 'numeric', year: 'numeric' });
const weekday = dateFmt({ weekday: 'long', month: 'short', day: 'numeric' });
/** 2026-12-24, whatever the viewer's language. */
const isoDay = (t) => {
  const d = new Date(t * 1000);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
};
const monthName = dateFmt({ month: 'short' });
const year = dateFmt({ year: 'numeric' });
const clock = dateFmt({ hour: 'numeric', minute: '2-digit' });

/** One way of writing a length of time, used everywhere. */
function duration(s) {
  if (s < HOUR) return 'under an hour';
  if (s < 2 * DAY) return plural(Math.round(s / HOUR), 'hour');
  return plural(Math.round(s / DAY), 'day');
}
const atLeast = (s, minimum) => (minimum ? `${duration(s).replace(' ', '+ ')}` : duration(s));

function ago(t) {
  const s = Date.now() / 1000 - t;
  if (s < 90) return 'just now';
  if (s < HOUR) return `${Math.round(s / 60)} min ago`;
  return `${duration(s)} ago`;
}

/* ------------------------------------------------------------------- data */

const db = { avatars: {}, status: null, members: [], byId: new Map(), events: [], now: 0, lastVisit: null, newsFrom: null };
const roleName = (i) => db.status.roles[i]?.name ?? 'Unknown';

async function getJSON(file) {
  const res = await fetch(`stats/${file}`, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`stats/${file} returned ${res.status}`);
  return res.json();
}

async function load() {
  const [status, payload] = await Promise.all([getJSON('status.json'), getJSON('members.json')]);
  db.status = status;
  db.now = status.checkedAt;
  const people = decodeMembers(payload);
  db.members = people.map((m) => describeMember(m, db.now));
  db.byId = new Map(db.members.map((m) => [m.id, m]));
  db.events = buildEvents(people);
}

/** Pictures come after the page itself; until then, and if this fails, initials show. */
async function loadAvatars() {
  try {
    db.avatars = await getJSON('avatars.json');
    document.querySelectorAll('.avatar[data-id]').forEach((n) => {
      if (!n.querySelector('img')) n.insertAdjacentHTML('beforeend', picture(n.dataset.id));
    });
  } catch { /* initials it is */ }
}

/* ------------------------------------------------- address bar = the state */

// Looked up with words from the address, so without built-ins such as "constructor".
const PAGES = { __proto__: null };
const PERIODS = [['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['0', 'All time']];
const PAGE_SIZE = 100;
let route = { page: 'overview', params: new URLSearchParams() };
let shown = PAGE_SIZE;

function readRoute() {
  const [page, query] = location.hash.slice(1).split('?');
  return { page: PAGES[page] ? page : 'overview', params: new URLSearchParams(query) };
}
function hashFor(page, params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') p.set(k, v);
  const text = p.toString(); // not p.size: Safari 16 and older don't have it
  return `#${page}${text ? `?${text}` : ''}`;
}
/** The current address with some settings changed. */
const here = (patch) => hashFor(route.page, { ...Object.fromEntries(route.params), ...patch });
const param = (key, fallback = '') => route.params.get(key) ?? fallback;
const days = () => (PERIODS.some(([v]) => v === param('days')) ? Number(param('days')) : 30);

/* --------------------------------------------------------- shared pieces */

const KINDS = {
  join: { icon: '+', cls: 'joined', label: 'Joined' },
  rejoin: { icon: '+', cls: 'joined', label: 'Came back' },
  leave: { icon: '−', cls: 'left', label: 'Left' },
  promote: { icon: '↑', cls: 'promoted', label: 'Promoted' },
  demote: { icon: '↓', cls: 'demoted', label: 'Demoted' },
  rename: { icon: 'Aa', cls: 'renamed', label: 'Renamed' },
};

const picture = (id) => (db.avatars[id]
  ? `<img src="https://tr.rbxcdn.com/30DAY-AvatarHeadshot-${db.avatars[id]}-Png/100/100/AvatarHeadshot/Webp/noFilter" alt="" loading="lazy">` : '');
const avatar = (m, big) => `<span class="avatar${big ? ' big' : ''}" data-id="${m.id}" aria-hidden="true">${esc((m.username[0] || '?').toUpperCase())}${picture(m.id)}</span>`;

const signed = (n) => (n ? `${n > 0 ? '+' : '−'}${num(Math.abs(n))}` : '');
/** A tiny line without axes, scaled to its own range. */
function sparkline(values) {
  const lo = Math.min(...values);
  const span = Math.max(...values) - lo || 1;
  const at = values.map((v, i) => `${((i / (values.length - 1)) * 88 + 1).toFixed(1)},${(23 - ((v - lo) / span) * 20).toFixed(1)}`);
  return `<svg class="spark" viewBox="0 0 90 26" width="90" height="26" aria-hidden="true"><polyline points="${at.join(' ')}"/></svg>`;
}

/** Same heading, same filter order, on every page: search, rank, type, period. */
function pageHead(title, summary, controls = []) {
  return `<div class="head"><div><h1>${title}</h1><p id="summary">${summary}</p></div>
    ${controls.length ? `<div class="controls">${controls.join('')}</div>` : ''}</div>`;
}
const searchBox = () => `<input class="field search" type="search" data-param="q" value="${esc(param('q'))}"
  placeholder="Search names" aria-label="Search names" autocomplete="off" spellcheck="false">`;
const dropdown = (key, label, options, value = param(key)) => `<select class="field" data-param="${key}" aria-label="${label}">
  ${options.map(([v, text]) => `<option value="${v}"${String(v) === String(value) ? ' selected' : ''}>${esc(text)}</option>`).join('')}</select>`;
const rankFilter = () => dropdown('rank', 'Rank', [['', 'All ranks'],
  ...db.status.roles.map((r, i) => [i, r.name]).reverse()]);
/** A day or week opened from a chart: on=2026-12-22, and for=7 when it is a week. */
function pickedDays() {
  const [, y, m, d] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(param('on')) || [];
  if (!y) return null;
  const count = Math.min(366, Math.max(1, Math.floor(Number(param('for'))) || 1));
  const at = (offset) => new Date(y, m - 1, d - 0 + offset).getTime() / 1000;
  return { from: at(0), to: at(count), last: at(count - 1), count };
}
const periodPicker = () => `<div class="period" role="group" aria-label="Period">${PERIODS.map(([v, text]) => (
  `<a href="${here({ days: v === '30' ? '' : v, since: '', on: '', for: '' })}"${!param('since') && !pickedDays() && Number(v) === days() ? ' aria-current="true"' : ''}>${text}</a>`)).join('')}</div>`;

const matches = (m, q) => !q || [m.username, m.displayName, ...m.names.map((n) => n[1])].some((n) => n.toLowerCase().includes(q));
const query = () => param('q').trim().toLowerCase();

function eventText(e) {
  const to = `<b>${esc(roleName(e.to))}</b>`;
  switch (e.type) {
    case 'join': return `joined as ${to}`;
    case 'rejoin': return `came back as ${to}
      <span class="dim">${duration(e.after)} after leaving${e.from === null || e.from === e.to ? '' : ` as ${esc(roleName(e.from))}`}</span>`;
    case 'leave': return `left, was <b>${esc(roleName(e.from))}</b>`;
    case 'rename': return `changed name from <b>${esc(e.oldName)}</b>`;
    default: return `${e.type === 'promote' ? 'promoted' : 'demoted'} ${e.back ? 'back ' : ''}to ${to}
      <span class="dim">from ${esc(roleName(e.from))} after ${atLeast(e.after, e.afterIsMinimum)}</span>`;
  }
}
const eventRow = (e, withDate) => `<li><a class="event" href="${here({ who: e.id })}">
  <span class="badge ${KINDS[e.type].cls}" title="${KINDS[e.type].label}">${KINDS[e.type].icon}</span>
  ${avatar(e.member)}
  <span class="what"><strong>${esc(e.member.username)}</strong> ${eventText(e)}</span>
  <time datetime="${new Date(e.t * 1000).toISOString()}">${withDate ? `${shortDate(e.t)}, ` : ''}${clock(e.t)}</time></a></li>`;

const more = (total) => (total > shown
  ? `<button class="more" type="button" id="more">Show ${num(Math.min(PAGE_SIZE, total - shown))} more of ${num(total - shown)}</button>` : '');

function changeSummary(n) {
  const parts = [[n.joined, 'joined'], [n.left, 'left'], [n.promoted, 'promoted'], [n.demoted, 'demoted']]
    .filter(([c]) => c).map(([c, word]) => `${num(c)} ${word}`);
  return parts.join(', ') || 'no changes';
}

const daySummary = (events) => {
  const text = changeSummary(countChanges(events, 0));
  const renames = events.filter((e) => e.type === 'rename').length;
  if (!renames) return text;
  return `${text === 'no changes' ? '' : `${text}, `}${plural(renames, 'new name')}`;
};

/** The overview as plain text, laid out for a Discord message. */
function summaryText({ span, people, growth, n, climbers, from }) {
  const plain = (name) => name.replace(/[_*~`|\\]/g, '\\$&'); // Discord reads these as formatting
  const to = new Map();
  for (const e of db.events) if (e.type === 'promote' && e.t >= from) to.set(e.to, (to.get(e.to) || 0) + 1);
  const link = location.href.split('#')[0] + (days() === 30 ? '' : hashFor('overview', { days: param('days') }));
  return [
    `**${db.status.title}, ${span}**`,
    `Members: ${num(people)}${growth ? ` (${signed(growth)})` : ''}`,
    `Joined: ${num(n.joined)}`, `Left: ${num(n.left)}`, `Promoted: ${num(n.promoted)}`, `Demoted: ${num(n.demoted)}`,
    to.size ? `Promoted to: ${[...to].sort((a, b) => b[0] - a[0]).map(([role, count]) => `${roleName(role)} ${num(count)}`).join(', ')}` : '',
    climbers.length ? `Biggest climbers: ${climbers.map((c) => `${plain(c.member.username)} (+${c.ranks}, now ${roleName(c.to)})`).join(', ')}` : '',
    link,
  ].filter(Boolean).join('\n');
}
let summary = '';

/* --------------------------------------------------------------- overview */

PAGES.overview = () => {
  const { now, events, members, status } = db;
  const period = buildPeriod(days(), now, status.trackingSince);
  const n = countChanges(events, period.from);
  const was = period.previous && countChanges(events, period.previous.from, period.previous.to);
  const people = members.filter((m) => m.present).length;
  const started = !days();
  // Just before the period, or for "all time" the first count ever taken.
  const before = started ? status.trackingSince : period.from - 1;
  const growth = people - headcountAt(members, [before])[0];
  const span = started ? `since ${shortDate(status.trackingSince)}` : `in the last ${days()} days`;

  const bins = buildBins(period).map((b, i, all) => {
    const c = countChanges(events, b.from, i === all.length - 1 ? Infinity : b.to);
    const lastDay = startOfDay(b.to - 1);
    const long = b.days === 1 ? weekday(b.from) : `${shortDate(b.from)} to ${shortDate(lastDay)}`;
    return { short: shortDate(b.from), long, values: c, from: b.from, days: b.days };
  });
  const each = period.days > 45 ? 'week' : 'day';
  const open = (type) => (i) => {
    location.hash = hashFor('activity', { type, on: isoDay(bins[i].from), for: bins[i].days > 1 ? bins[i].days : '' });
  };

  const steps = Math.min(160, Math.max(24, period.days * 4));
  const start = started ? status.trackingSince : period.from;
  const times = Array.from({ length: steps + 1 }, (_, i) => start + ((now - start) * i) / steps);
  const line = headcountAt(members, times).map((value, i) => ({
    value, short: shortDate(times[i]), long: `${shortDate(times[i])}, ${clock(times[i])}`,
  }));

  const tile = (label, value, cls, type) => {
    const key = label.toLowerCase();
    const note = was ? `${num(was[key])} in the ${days()} days before` : span;
    return `<a class="tile" href="${hashFor('activity', { type, days: param('days') })}">
      <span class="tile-label"><i class="key ${cls}"></i>${label}</span><b>${num(value)}</b><span class="dim">${note}</span></a>`;
  };

  const ranks = buildRankStats(members, status.roles, now, period.from);
  const biggest = Math.max(...ranks.map((r) => r.people));
  const sizesBefore = rankSizesAt(members, status.roles, [before]);
  const climbers = buildClimbers(members, period.from).slice(0, 5);
  const months = buildMonths(events, members, status.trackingSince, now).slice(0, 12);
  const monthLink = (m, i) => {
    const end = m.current ? now : months[i - 1].from - 1;
    return hashFor('activity', { on: isoDay(m.from), for: Math.round((startOfDay(end) - startOfDay(m.from)) / DAY) + 1 });
  };
  const sinceVisit = db.lastVisit && countChanges(events, db.newsFrom);
  summary = summaryText({ span: span.replace('in the ', ''), people, growth, n, climbers, from: period.from });
  const news = sinceVisit && Object.values(sinceVisit).some(Boolean);

  return {
    html: `
    ${pageHead('Overview', `What changed ${span}.`, ['<button class="field" type="button" id="copy">Copy summary</button>', periodPicker()])}
    ${news ? `<a class="since" href="${hashFor('activity', { since: Math.floor(db.newsFrom) })}">
      <b>Since your last visit ${ago(db.lastVisit)}:</b> ${changeSummary(sinceVisit)} <span class="go">See them</span></a>` : ''}
    <div class="tiles">
      <a class="tile" href="${hashFor('members', {})}"><span class="tile-label">Members now</span><b>${num(people)}</b>
        <span class="dim">${growth >= 0 ? '+' : '−'}${num(Math.abs(growth))} ${span}</span></a>
      ${tile('Joined', n.joined, 'joined', 'join')}
      ${tile('Left', n.left, 'left', 'leave')}
      ${tile('Promoted', n.promoted, 'promoted', 'promote')}
      ${tile('Demoted', n.demoted, 'demoted', 'demote')}
    </div>
    <div class="grid">
      <section class="card wide"><h2>Members over time</h2><div class="chart" id="c-heads"></div></section>
      <section class="card"><div class="card-head"><h2>Members in each rank</h2><span class="dim">${started ? `change ${span}` : `${days()}-day change`}</span></div>
        <ul class="bars">${ranks.slice().reverse().map((r) => `<li><a href="${hashFor('members', { rank: r.index })}">
          <span>${esc(r.role.name)}</span><span class="track">${r.people ? `<i style="width:${(r.people / biggest) * 100}%"></i>` : ''}</span><b>${num(r.people)}</b>
          <small title="Change ${span}">${signed(r.people - sizesBefore[r.index][0])}</small></a></li>`).join('')}</ul></section>
      <section class="card half"><h2>Joined and left each ${each}</h2>
        <p class="legend"><span><i class="key joined"></i>Joined</span><span><i class="key left"></i>Left</span></p>
        <div class="chart" id="c-flow"></div></section>
      <section class="card half"><h2>Promotions each ${each}</h2>
        <div class="chart" id="c-promos"></div></section>
      <section class="card half"><div class="card-head"><h2>Biggest climbers</h2><span class="dim">${span}</span></div>
        ${climbers.length ? `<ul class="events">${climbers.map((c) => `<li><a class="event climber" href="${here({ who: c.member.id })}">${avatar(c.member)}
          <span class="what"><strong>${esc(c.member.username)}</strong><span class="dim">${esc(roleName(c.from))} to ${esc(roleName(c.to))} in ${atLeast(c.took, c.tookIsMinimum)}</span></span>
          <b>+${plural(c.ranks, 'rank')}</b></a></li>`).join('')}</ul>` : '<p class="dim">Nobody has moved up yet.</p>'}</section>
      <section class="card half months"><h2>Month by month</h2><table>
        <thead><tr><th scope="col">Month</th><th scope="col">Joined</th><th scope="col">Left</th><th scope="col">Promoted</th><th scope="col">Demoted</th><th scope="col">Members</th></tr></thead>
        <tbody>${months.map((m, i) => `<tr data-href="${monthLink(m, i)}"><th scope="row"><a href="${monthLink(m, i)}">${monthName(m.from)}<i class="wide-only"> ${year(m.from)}</i></a>${m.current ? ' <span>so far</span>' : m.partial ? ` <span>from ${shortDate(m.from)}</span>` : ''}</th>
          ${[m.joined, m.left, m.promoted, m.demoted, m.people].map((v) => `<td class="n">${num(v)}</td>`).join('')}</tr>`).join('')}</tbody></table></section>
      <section class="card full"><div class="card-head"><h2>Latest changes</h2><a class="go" href="${hashFor('activity', { days: param('days') })}">All activity</a></div>
        <ul class="events">${events.filter((e) => e.type !== 'rename').slice(0, 10).map((e) => eventRow(e, true)).join('')}</ul></section>
    </div>`,
    after() {
      lineChart($('#c-heads'), {
        points: line, unit: 'members', label: `Members went from ${num(line[0].value)} to ${num(people)} ${span}.`,
      });
      columnChart($('#c-flow'), {
        bins, onPick: open('flow'), label: `${num(n.joined)} joined and ${num(n.left)} left ${span}.`,
        series: [{ key: 'joined', label: 'joined', cls: 'joined' }, { key: 'left', label: 'left', cls: 'left', down: true }],
      });
      columnChart($('#c-promos'), {
        bins, onPick: open('promote'), label: `${num(n.promoted)} promotions ${span}.`,
        series: [{ key: 'promoted', label: 'promoted', cls: 'promoted' }],
      });
    },
  };
};

/* --------------------------------------------------------------- activity */

const TYPES = {
  __proto__: null,
  flow: ['join', 'rejoin', 'leave'],
  join: ['join', 'rejoin'], rejoin: ['rejoin'], leave: ['leave'], promote: ['promote'], demote: ['demote'], rename: ['rename'],
};

PAGES.activity = () => {
  const type = TYPES[param('type')] ? param('type') : '';
  const rank = param('rank');
  const asked = Number(param('since'));
  const since = asked > 0 && asked <= db.now ? asked : null;
  const picked = pickedDays();
  const from = picked?.from ?? since ?? buildPeriod(days(), db.now, db.status.trackingSince).from;
  const list = db.events.filter((e) => e.t >= from && (!picked || e.t < picked.to)
    && (!type || TYPES[type].includes(e.type))
    && (rank === '' || e.from === Number(rank) || e.to === Number(rank))
    && matches(e.member, query()));

  const perDay = new Map();
  for (const e of list) {
    const day = startOfDay(e.t);
    if (!perDay.has(day)) perDay.set(day, []);
    perDay.get(day).push(e);
  }
  const groups = new Map();
  for (const e of list.slice(0, shown)) {
    const day = startOfDay(e.t);
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(e);
  }
  const span = picked ? (picked.count === 1 ? `on ${weekday(picked.from)}` : `from ${shortDate(picked.from)} to ${shortDate(picked.last)}`)
    : since ? `since your last visit (${shortDate(since)}, ${clock(since)})`
    : days() ? `in the last ${days()} days` : `since ${shortDate(db.status.trackingSince)}`;

  return {
    html: `
    ${pageHead('Activity', `${plural(list.length, 'change')} ${span}.`, [
      searchBox(), rankFilter(),
      dropdown('type', 'Type of change', [['', 'All changes'], ['join', 'Joined'], ['rejoin', 'Came back'], ['leave', 'Left'], ['flow', 'Joined or left'], ['promote', 'Promoted'], ['demote', 'Demoted'], ['rename', 'Name changes']], type),
      periodPicker(),
    ])}
    <div id="results">${[...groups].map(([day, items]) => `<section class="card day">
      <div class="card-head"><h2>${weekday(day)}</h2><span class="dim">${daySummary(perDay.get(day))}</span></div><ul class="events">${items.map((e) => eventRow(e)).join('')}</ul></section>`).join('')
      || empty('No changes match these filters.')}
    ${more(list.length)}</div>`,
  };
};

const empty = (text) => `<div class="card empty"><p>${text}</p><a class="go" href="#${route.page}">Clear filters</a></div>`;

/* ---------------------------------------------------------------- members */

const SORTS = {
  __proto__: null,
  rank: ['Highest rank', (a, b) => b.role - a.role || a.roleSince - b.roleSince],
  longest: ['Longest in rank', (a, b) => a.roleSince - b.roleSince || b.role - a.role],
  shortest: ['Newest in rank', (a, b) => b.roleSince - a.roleSince || b.role - a.role],
  joined: ['Newest members', (a, b) => b.joined - a.joined || b.role - a.role],
  promotions: ['Most promotions', (a, b) => b.promotions - a.promotions || b.role - a.role],
  name: ['Name', (a, b) => a.username.localeCompare(b.username)],
};
const COLUMNS = [['Member', 'name'], ['Rank', 'rank'], ['Time in rank', 'longest'], ['Joined', 'joined'], ['Promotions', 'promotions']];

const joinedText = (m) => (m.joinedIsMinimum ? `Before ${fullDate(m.joined)}` : fullDate(m.joined));

/** The list as filtered and sorted on screen, as a spreadsheet file. */
function downloadList(list) {
  const rows = [['Username', 'Display name', 'Rank', 'In rank since', 'Joined', 'Promotions', 'Profile'], ...list.map((m) => [
    m.username, m.displayName, roleName(m.role),
    `${m.roleSinceIsMinimum ? 'before ' : ''}${isoDay(m.roleSince)}`, `${m.joinedIsMinimum ? 'before ' : ''}${isoDay(m.joined)}`,
    m.promotions, `https://www.roblox.com/users/${m.id}/profile`,
  ])];
  // A leading apostrophe stops spreadsheets running a name such as "=1+1" as a formula.
  const cell = (v) => `"${String(v).replace(/^(?=[=+\-@\t\r])/, "'").replace(/"/g, '""')}"`;
  const url = URL.createObjectURL(new Blob([`\ufeff${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`], { type: 'text/csv' }));
  Object.assign(document.createElement('a'), { href: url, download: `members-${isoDay(db.now)}.csv` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

let listed = [];
PAGES.members = () => {
  const sort = SORTS[param('sort')] ? param('sort') : 'rank';
  const rank = param('rank');
  const list = db.members
    .filter((m) => m.present && (rank === '' || m.role === Number(rank)) && matches(m, query()))
    .sort((a, b) => SORTS[sort][1](a, b) || a.username.localeCompare(b.username));
  listed = list;
  // Searching for someone who has left should still find them.
  const former = query() ? db.members.filter((m) => !m.present && (rank === '' || m.role === Number(rank)) && matches(m, query()))
    .sort((a, b) => b.roleSince - a.roleSince) : [];

  return {
    html: `
    ${pageHead('Members', `${plural(list.length, 'member')}${rank === '' ? '' : ` at ${esc(roleName(Number(rank)))}`}.`, [
      searchBox(), rankFilter(),
      dropdown('sort', 'Sort by', Object.entries(SORTS).map(([k, [label]]) => [k, `Sort: ${label}`]), sort),
    ])}
    <div id="results">${list.length ? `<div class="card table"><table>
      <thead><tr>${COLUMNS.map(([label, key]) => {
        const on = key === sort || (key === 'longest' && sort === 'shortest');
        const order = { name: 'ascending', shortest: 'ascending' }[sort] || 'descending';
        return `<th scope="col"${on ? ` aria-sort="${order}"` : ''}><a href="${here({ sort: key })}">${label}</a></th>`;
      }).join('')}</tr></thead>
      <tbody>${list.slice(0, shown).map((m) => `<tr data-href="${here({ who: m.id })}">
        <td><a class="person" href="${here({ who: m.id })}">${avatar(m)}<span><strong>${esc(m.username)}</strong>
          ${m.displayName !== m.username ? `<span class="dim wide-only">${esc(m.displayName)}</span>` : ''}
          <span class="dim phone-only">${esc(roleName(m.role))}</span></span></a></td>
        <td>${esc(roleName(m.role))}</td>
        <td class="n">${atLeast(m.timeInRole, m.roleSinceIsMinimum)}</td>
        <td class="n">${joinedText(m)}</td>
        <td class="n">${m.promotions}</td></tr>`).join('')}</tbody></table></div>` : former.length ? '' : empty('Nobody matches these filters.')}
    ${more(list.length)}
    ${former.length ? `<section class="card"><h2>No longer in the department</h2><ul class="events">${former.slice(0, 20).map((m) => `<li><a class="event" href="${here({ who: m.id })}">${avatar(m)}
      <span class="what"><strong>${esc(m.username)}</strong> <span class="dim">was ${esc(roleName(m.role))}</span></span><time>${fullDate(m.roleSince)}</time></a></li>`).join('')}</ul></section>` : ''}
    ${list.length ? '<button class="link" type="button" id="download">Download this list for a spreadsheet</button>' : ''}</div>`,
  };
};

/* ------------------------------------------------------------------ ranks */

/** Percentages of fewer people than this would mislead. */
const ENOUGH_PEOPLE = 10;

/** What happens to new recruits: one column per day since joining, split by where they are. */
function recruitPaths(paths) {
  const title = '<h2>What happens to new recruits</h2>';
  if (!paths) return { html: `<section class="card half">${title}<p class="dim">Too few recruits to say yet.</p></section>` };

  const { lowest, days: columns, marks, waited } = paths;
  const start = roleName(lowest);
  const above = db.status.roles.slice(lowest + 1);
  const series = [{ label: 'Left', cls: 'left' }, { label: esc(start), cls: 'still' }, ...above.slice(0, PATH_RANKS).map((r, i) => ({
    label: `${esc(r.name)}${i === PATH_RANKS - 1 && above.length > PATH_RANKS ? ' or higher' : ''}`, cls: `up${i + 1}`,
  }))];

  // One rounding for the text, the table and the pop-up, so they never disagree.
  const say = (share, count) => `${count && !share ? '<1' : share}%`;
  const sum = (list) => list.reduce((a, b) => a + b, 0);
  const read = ({ counts }) => {
    const share = shares(counts);
    return { up: say(sum(share.slice(2)), sum(counts.slice(2))), still: say(share[1], counts[1]), left: say(share[0], counts[0]) };
  };
  const key = marks.find((m) => m.day === 30) ?? marks[marks.length - 1];
  const then = read(key);
  const story = `After ${key.day} days, ${then.up} hold a higher rank, ${then.still} are still at ${start} and ${then.left} have left.`;
  const row = (label, cls, part) => `<tr><th scope="row"><i class="key ${cls}"></i>${label}</th>${marks.map((m) => `<td class="n">${esc(read(m)[part])}</td>`).join('')}</tr>`;

  return {
    html: `<section class="card half months paths"><div class="card-head">${title}
        <a class="go" href="${hashFor('members', { rank: lowest, sort: 'longest' })}">Who is waiting longest</a></div>
      <p class="dim">${esc(story)}${waited.people >= ENOUGH_PEOPLE
        ? ` Of those still at ${esc(start)} then, <b>${pct(waited.promoted, waited.people)}% were promoted in the next 60 days</b>.` : ''}</p>
      <p class="legend">${series.map((s) => `<span><i class="key ${s.cls}"></i>${s.label}</span>`).join('')}</p>
      <div class="chart" id="c-paths"></div>
      <table><thead><tr><th scope="col">Days since joining</th>${marks.map((m) => `<th scope="col">${m.day}</th>`).join('')}</tr></thead>
        <tbody>${row('Higher rank', 'up', 'up')}${row(`Still ${esc(start)}`, 'still', 'still')}${row('Left', 'left', 'left')}
          <tr class="dim"><th scope="row">Recruits counted</th>${marks.map((m) => `<td class="n">${num(m.people)}</td>`).join('')}</tr></tbody></table></section>`,
    draw() {
      const every = columns[columns.length - 1].day > 45 ? 30 : 7;
      shareChart($('#c-paths'), {
        series, label: story,
        columns: columns.map(({ day, counts, people }) => ({
          counts, texts: shares(counts).map((v, i) => esc(say(v, counts[i]))),
          short: day % every ? '' : day ? `${day} days` : 'Joined',
          long: `${day ? `${plural(day, 'day')} after joining` : 'When they joined'}, ${plural(people, 'recruit')}`,
        })),
      });
    },
  };
}

/** Who left and came back: how many, how soon, and the latest few by name. */
function returnCards(recruitsAfter30) {
  const { returns, people, here: stayed, typicalAway, monthLater, within } = buildReturns(db.members, db.now);
  if (!returns.length) return '';
  const again = monthLater.people < ENOUGH_PEOPLE ? ''
    : ` Once back, <b>${pct(monthLater.left, monthLater.people)}% have left again after 30 days</b>${recruitsAfter30 ? `, compared with ${shares(recruitsAfter30.counts)[0]}% of new recruits` : ''}.`;
  return `<div class="grid">
    <section class="card half returns"><h2>Who comes back</h2>
      <p class="dim">${plural(people, 'person has', 'people have')} left and come back${typicalAway ? `, typically after ${duration(typicalAway)}` : ''}.
        ${num(stayed)} of them ${stayed === 1 ? 'is' : 'are'} still here.${again}</p>
      ${within.length ? `<ul class="bars roomy">${within.map((w) => `<li><div><span>Back within ${w.days} days</span>
        <span class="track">${w.back ? `<i style="width:${(w.back / w.left) * 100}%"></i>` : ''}</span>
        <b>${w.back && !pct(w.back, w.left) ? '<1' : pct(w.back, w.left)}% <span class="dim">${num(w.back)} of ${num(w.left)}</span></b></div></li>`).join('')}</ul>
      <p class="legend">Each row counts everyone who left at least that long ago.</p>` : ''}</section>
    <section class="card half"><div class="card-head"><h2>Latest returns</h2><a class="go" href="${hashFor('activity', { type: 'rejoin', days: '0' })}">All returns</a></div>
      <ul class="events">${returns.slice(0, 6).map((r) => `<li><a class="event climber" href="${here({ who: r.member.id })}">${avatar(r.member)}
        <span class="what"><strong>${esc(r.member.username)}</strong><span class="dim">Was ${esc(roleName(r.from))}${r.again ? ', left again' : ''}</span></span>
        <span class="end"><b>${duration(r.back - r.left)} away</b><span class="dim">Back ${shortDate(r.back)}</span></span></a></li>`).join('')}</ul></section></div>`;
}

PAGES.ranks = () => {
  const { now, status, members } = db;
  const ranks = buildRankStats(members, status.roles, now, buildPeriod(30, now, status.trackingSince).from);
  const month = buildPeriod(30, now, status.trackingSince).from - 1;
  const times = Array.from({ length: 45 }, (_, i) => status.trackingSince + ((now - status.trackingSince) * i) / 44);
  const sizes = rankSizesAt(members, status.roles, times);
  const monthAgo = rankSizesAt(members, status.roles, [month]);
  const longest = Math.max(1, ...ranks.map((r) => r.slowWait || 0));
  const recruits = buildReached(members, status.roles, now);
  const steps = recruits.reached.map((count, i) => ({ count, i })).filter((s) => s.count && status.roles[s.i].name !== 'No rank');

  const wait = (r) => {
    if (r.typicalWait == null) return '<span class="dim">Too few promotions to say</span>';
    return `<span class="wait"><b>${duration(r.typicalWait)}</b>
      <span class="range"><i style="left:${(r.quickWait / longest) * 100}%;width:${Math.max(1.5, ((r.slowWait - r.quickWait) / longest) * 100)}%"></i></span>
      <span class="dim">most ${Math.round(r.quickWait / DAY) || 'under 1'} to ${duration(r.slowWait)}</span></span>`;
  };
  const outcome = (r) => {
    if (r.seen < ENOUGH_PEOPLE) return '<span class="dim">Too few people to say</span>';
    const parts = [['promoted', r.up, 'promoted'], ['demoted', r.down, 'demoted'], ['left', r.left, 'left the group'], ['still', r.still, 'still there']].filter((p) => p[1]);
    return `<span class="split" aria-hidden="true">${parts.map(([cls, n, label]) => `<i class="${cls}" style="flex:${n}" title="${n} ${label}"></i>`).join('')}</span>
      <span class="dim">${[[r.up, 'promoted'], [r.down, 'demoted'], [r.left, 'left']].filter(([n]) => n).map(([n, word]) => `${pct(n, r.seen) || '<1'}% ${word}`).join(', ')}</span>`;
  };

  const afterJoining = buildPaths(members, status.roles, now);
  const paths = recruitPaths(afterJoining);

  return {
    after: paths.draw,
    html: `
    ${pageHead('Ranks', 'How big each rank is, how long it takes, and what happens to the people in it.')}
    <div class="card table ranks"><table>
      <thead><tr><th scope="col">Rank</th><th scope="col">Members <span title="Change in the last 30 days">(30-day change)</span></th><th scope="col">Size since ${shortDate(status.trackingSince).replace(' ', '&nbsp;')}</th><th scope="col">Promoted, 30 days</th>
        <th scope="col">Typical wait for promotion</th><th scope="col">What became of people who got here</th></tr></thead>
      <tbody>${ranks.slice().reverse().map((r) => `<tr data-href="${hashFor('members', { rank: r.index })}">
        <td><a href="${hashFor('members', { rank: r.index })}"><strong>${esc(r.role.name)}</strong></a></td>
        <td class="n" data-label="Members"><span class="count">${num(r.people)}</span> <span class="dim">${signed(r.people - monthAgo[r.index][0])}</span></td>
        <td data-label="Since ${shortDate(status.trackingSince)}">${sparkline(sizes[r.index])}</td>
        <td class="n" data-label="Promoted (30d)">${num(r.promotedRecently)}</td>
        <td data-label="Typical wait"${r.typicalWait == null ? ' class="few"' : ''}>${wait(r)}</td>
        <td data-label="Outcome"${r.seen < ENOUGH_PEOPLE ? ' class="few"' : ''}>${outcome(r)}</td></tr>`).join('')}</tbody></table>
      <p class="legend foot-legend"><span><i class="key promoted"></i>Promoted</span><span><i class="key demoted"></i>Demoted</span>
        <span><i class="key left"></i>Left the group</span><span><i class="key still"></i>Still there</span></p></div>
    <p class="note">Waits and outcomes cover everyone seen arriving in a rank since ${fullDate(status.trackingSince)}.
      The typical wait counts only people who were promoted: half waited less, half waited longer.</p>
    <div class="grid">${paths.html}
    <section class="card half"><h2>How far new recruits get</h2>
      <p class="dim">The highest rank reached so far by the ${plural(recruits.total, 'person', 'people')} who joined at least ${recruits.days} days ago.</p>
      <ul class="bars roomy">${steps.map((s) => `<li><div><span>${s.i === steps[0].i ? 'Joined' : `${esc(roleName(s.i))} or higher`}</span>
        <span class="track"><i style="width:${(s.count / recruits.total) * 100}%"></i></span>
        <b>${num(s.count)} <span class="dim">${pct(s.count, recruits.total) || '<1'}%</span></b></div></li>`).join('')}</ul></section></div>
    <section class="card months cohorts"><h2>Recruits by the month they joined</h2>
      <p class="dim">Newer groups have had less time, so their share promoted and their typical wait will both still rise.</p><table>
      <thead><tr><th scope="col">Joined in</th><th scope="col">Recruits</th><th scope="col">Still here</th><th scope="col">Promoted</th><th scope="col">Typical first wait</th><th scope="col">Highest rank</th></tr></thead>
      <tbody>${buildCohorts(members).slice(0, 12).map((c) => `<tr><th scope="row">${monthName(c.from)}<i class="wide-only"> ${year(c.from)}</i></th>
        <td class="n">${num(c.joined)}</td><td class="n">${pct(c.here, c.joined)}%</td><td class="n">${pct(c.promoted, c.joined)}%</td>
        <td class="n">${c.wait == null ? '<span class="dim">Too few</span>' : duration(c.wait)}</td><td>${esc(roleName(c.best))}</td></tr>`).join('')}</tbody></table></section>
    ${returnCards(afterJoining?.marks.find((m) => m.day === 30))}`,
  };
};

/* ---------------------------------------------------------------- profile */

function profileHTML(m) {
  const typical = m.present && buildRankStats(db.members, db.status.roles, db.now)[m.role].typicalWait;
  const facts = [
    m.present
      ? ['In this rank', `${atLeast(m.timeInRole, m.roleSinceIsMinimum)}`, m.roleSinceIsMinimum ? `since before ${fullDate(m.roleSince)}` : `since ${fullDate(m.roleSince)}`]
      : ['Left', m.leftAt ? fullDate(m.leftAt) : 'Moved out of the department', ''],
    ['Joined', joinedText(m), ''],
    ['Promotions', num(m.promotions), m.demotions ? plural(m.demotions, 'demotion') : ''],
    typical ? ['Typical wait at this rank', duration(typical), 'for people who got promoted'] : null,
  ].filter(Boolean);

  const history = m.history.map(([t, role], i) => {
    const next = m.history[i + 1];
    if (role < 0) return `<li class="gone"><strong>${role === -1 ? 'Left the group' : 'Moved out of the department'}</strong><span class="dim">${fullDate(t)}${next ? ` to ${fullDate(next[0])},
      ${duration(next[0] - t)}` : ''}</span></li>`;
    const minimum = i === 0 && m.preexisting;
    return `<li><strong>${esc(roleName(role))}</strong><span class="dim">${minimum ? 'Before ' : ''}${fullDate(t)}${next ? ` to ${fullDate(next[0])}` : ' to now'},
      ${atLeast((next ? next[0] : db.now) - t, minimum)}</span></li>`;
  }).reverse();

  return `<form method="dialog"><button class="close" aria-label="Close">×</button></form>
    <header>${avatar(m, true)}<div><h2 id="profile-name">${esc(m.username)}</h2>
      ${m.displayName !== m.username ? `<p class="dim">${esc(m.displayName)}</p>` : ''}
      <p>${m.present ? '' : 'Was '}${esc(roleName(m.role))}</p></div></header>
    <dl>${facts.map(([k, v, note]) => `<div><dt>${k}</dt><dd>${v}${note ? `<span class="dim">${note}</span>` : ''}</dd></div>`).join('')}</dl>
    <h3>Rank history</h3><ol class="history">${history.join('')}</ol>
    ${m.names.length ? `<h3>Earlier names</h3><ul class="plain">${m.names.slice().reverse().map(([t, n]) => `<li>${esc(n)} <span class="dim">until ${fullDate(t)}</span></li>`).join('')}</ul>` : ''}
    <a class="button" href="https://www.roblox.com/users/${m.id}/profile" target="_blank" rel="noopener">Open Roblox profile</a>`;
}

function syncProfile() {
  const box = $('#profile');
  const m = db.byId.get(Number(param('who')));
  if (!m) { if (box.open) box.close(); return; }
  box.innerHTML = profileHTML(m);
  box.scrollTop = 0;
  if (!box.open) box.showModal();
}

/* -------------------------------------------------------------- rendering */

let drawn = '';
/** Everything in the address except whose profile is open. */
const viewKey = () => here({ who: '' });

function render({ keepFocus } = {}) {
  const page = PAGES[route.page]();
  const active = keepFocus && document.activeElement?.dataset?.param;
  if (active === 'q' && $('#results')) {
    // While someone types, replace the results and leave the search box alone.
    const next = document.createElement('div');
    next.innerHTML = page.html;
    $('#results').replaceWith($('#results', next));
    $('#summary').replaceWith($('#summary', next));
  } else {
    clearCharts();
    $('#main').innerHTML = page.html;
    if (active) $(`[data-param="${active}"]`)?.focus();
  }
  page.after?.();
  drawn = viewKey();
  document.querySelectorAll('.nav a').forEach((a) => {
    if (a.dataset.page === route.page) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  document.title = `${$('h1').textContent} | ${db.status.title}`;
}

function navigate() {
  const before = route.page;
  route = readRoute();
  if (viewKey() !== drawn) {
    shown = PAGE_SIZE;
    render({ keepFocus: before === route.page });
    if (before !== route.page) scrollTo(0, 0);
  }
  syncProfile();
}

function showFreshness() {
  const { checkedAt } = db.status;
  const stale = Date.now() / 1000 - checkedAt > 6 * HOUR;
  const text = `${stale ? 'Out of date, last' : 'Last'} checked ${ago(checkedAt)}`;
  const n = $('#fresh');
  if (n.textContent !== text) n.textContent = text;
  n.classList.toggle('stale', stale);
  n.title = `${fullDate(checkedAt)}, ${clock(checkedAt)}`;
}

/* ----------------------------------------------------------------- events */

function setParam(key, value) {
  history.replaceState(null, '', here({ [key]: value }));
  navigate();
}
let typing;
document.addEventListener('input', (e) => {
  if (e.target.dataset.param !== 'q') return;
  clearTimeout(typing);
  const { value } = e.target;
  const { page } = route;
  typing = setTimeout(() => { if (route.page === page) setParam('q', value); }, 120);
});
document.addEventListener('change', (e) => {
  const { param: key } = e.target.dataset;
  if (key && key !== 'q') setParam(key, e.target.value);
});
document.addEventListener('click', (e) => {
  if (e.target.matches('.skip')) { // "#main" would be read as the name of a page
    e.preventDefault();
    $('#main').focus();
    return;
  }
  if (e.target.id === 'more') {
    const y = scrollY;
    shown += PAGE_SIZE;
    render();
    scrollTo(0, y);
    return;
  }
  if (e.target.id === 'copy') {
    const button = e.target;
    navigator.clipboard.writeText(summary).then(() => {
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = 'Copy summary'; }, 2000);
    }, () => prompt('Copy this summary:', summary));
    return;
  }
  if (e.target.id === 'download') { downloadList(listed); return; }
  const row = e.target.closest('tr[data-href]');
  if (row && !e.target.closest('a')) location.hash = row.dataset.href;
  if (e.target === $('#profile')) $('#profile').close(); // the backdrop
});
// "/" jumps to the search box, from any page.
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || $('#profile').open || e.target.matches('input, select, textarea')) return;
  e.preventDefault();
  if (!$('.search')) { history.pushState(null, '', '#members'); navigate(); }
  $('.search').focus();
});
$('#profile').addEventListener('close', () => {
  if (param('who')) { history.replaceState(null, '', here({ who: '' })); route = readRoute(); }
});
// Pictures that fail to load give way to the initial underneath.
document.addEventListener('error', (e) => { if (e.target.closest?.('.avatar')) e.target.remove(); }, true);
addEventListener('hashchange', navigate);

/** Pick up new data without a reload, but not while a profile is open. */
async function refresh() {
  showFreshness();
  if (document.hidden) return;
  try {
    const status = await getJSON('status.json');
    if (status.checkedAt === db.status.checkedAt) return;
    if ($('#profile').open) return;
    await load();
    const y = scrollY;
    render({ keepFocus: true });
    scrollTo(0, y);
    showFreshness();
    loadAvatars(); // newcomers' pictures
  } catch { /* offline: the page keeps working with what it has */ }
}

/**
 * "Since your last visit" means since the previous sitting, not the previous reload. News
 * counts from the newest data shown back then, not from the clock: a change can be noticed
 * just before a visit and only reach the site just after it.
 */
function rememberVisit() {
  try {
    const now = Date.now() / 1000;
    const seen = JSON.parse(localStorage.getItem('visit') || 'null');
    const newSitting = seen && now - seen.last > HOUR;
    db.lastVisit = newSitting ? seen.last : seen?.previous ?? null;
    db.newsFrom = (newSitting ? seen.newsFrom : seen?.previousNewsFrom) ?? db.lastVisit;
    const save = () => localStorage.setItem('visit', JSON.stringify({
      last: Date.now() / 1000, previous: db.lastVisit, newsFrom: db.now + 1, previousNewsFrom: db.newsFrom,
    }));
    save();
    addEventListener('pagehide', save);
  } catch { /* storage is blocked: the strip just never shows */ }
}

try {
  await load();
  rememberVisit();
  $('#title').textContent = db.status.title;
  $('#foot').innerHTML = `<p>${esc(db.status.scope)}
    ${db.status.hiddenPeople ? `${plural(db.status.hiddenPeople, 'account is', 'accounts are')} left out in total, so Roblox shows a slightly higher number.` : ''}</p>
    <p>Tracking began ${fullDate(db.status.trackingSince)}. Roblox doesn’t share older history, so for anyone already here then, “before” and “+” mean the real figure is higher.
    Times are when the tracker noticed a change, shown in your own time zone.</p>`;
  navigate();
  showFreshness();
  loadAvatars();
  setInterval(refresh, 60_000);
  document.addEventListener('visibilitychange', refresh);
} catch (err) {
  console.error(err);
  $('#main').innerHTML = `<div class="card empty"><p>The statistics could not be loaded. ${esc(err.message)}</p></div>`;
}
