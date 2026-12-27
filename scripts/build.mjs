#!/usr/bin/env node
/**
 * Turn data/ into the files the site loads:
 *
 *   docs/stats/status.json   when the group was last checked, and the list of ranks
 *   docs/stats/members.json  one cleaned timeline per person, one person per line
 *   docs/stats/avatars.json  picture ids, loaded after the page is up
 *
 * members.json holds only facts with timestamps, no "days so far" values, so it
 * changes when somebody actually moves and stays byte-identical when nobody does.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJSON, writeJSON, loadNDJSON, writeTextIfChanged } from './lib/store.mjs';
import { buildVisibility, cleanTimeline, leavesByMember, GONE, HIDDEN } from './lib/timeline.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const toSeconds = (iso) => (iso ? Math.round(Date.parse(iso) / 1000) : null);

/** Pure step: raw state in, site payloads out. */
export function buildPayloads({ cfg, group, roles, members, events, snapshots, status }) {
  const vis = buildVisibility(roles, cfg.roster);
  const leaves = leavesByMember(events);

  const people = [];
  const used = new Set();
  let hiddenPeople = 0;
  for (const m of members) {
    const timeline = cleanTimeline(m, leaves.get(m.id) || [], vis);
    if (!timeline) { if (!m.left) hiddenPeople++; continue; }
    timeline.forEach(([, role]) => used.add(role));
    people.push([m, timeline]);
  }

  // Ladder order, lowest first. The base role only appears if somebody really has it,
  // and a hidden role only appears if somebody is allowed to be shown in it.
  const ladder = roles
    .filter((r) => r.rank > 0 && (used.has(r.id) || (!r.isBase && !vis.roleHidden(r.id))))
    .sort((a, b) => a.rank - b.rank || Number(!!b.isBase) - Number(!!a.isBase));
  const indexOf = new Map(ladder.map((r, i) => [r.id, i]));
  const encode = (role) => (role === GONE ? -1 : role === HIDDEN ? -2 : indexOf.get(role) ?? -2);

  const rows = people
    .sort(([a], [b]) => a.id - b.id)
    .map(([m, timeline]) => [
      m.id,
      m.u,
      m.d && m.d !== m.u ? m.d : 0,
      m.boot ? 1 : 0,
      timeline.map(([t, role]) => [t, encode(role)]),
      ...(m.names?.length ? [m.names.map(([t, old]) => [toSeconds(t), old])] : []),
    ]);

  const lastSnapshot = snapshots[snapshots.length - 1];
  return {
    members: rows,
    status: {
      title: cfg.site?.title || group?.name || 'Group statistics',
      scope: cfg.site?.scope || '',
      groupUrl: group?.url || cfg.groupUrl || null,
      checkedAt: toSeconds(status?.checkedAt || lastSnapshot?.t),
      complete: status?.complete ?? lastSnapshot?.complete ?? true,
      trackingSince: toSeconds(snapshots[0]?.t),
      hiddenPeople,
      roles: ladder.map((r) => ({ name: r.isBase ? 'No rank' : r.name, rank: r.rank })),
    },
  };
}

async function main() {
  const DATA = process.env.RGS_DATA_DIR || path.join(ROOT, 'data');
  const DOCS = process.env.RGS_DOCS_DIR || path.join(ROOT, 'docs');

  // Without the list of roles nobody could be left out, not even the council.
  const roles = readJSON(path.join(DATA, 'roles.json'), []);
  if (!roles.length) throw new Error('roles.json is missing or damaged; keeping the site as it is.');

  const payloads = buildPayloads({
    cfg: readJSON(path.join(ROOT, 'config.json')), // no fallback: it says who to leave out
    group: readJSON(path.join(DATA, 'group.json')),
    roles,
    status: readJSON(path.join(DATA, 'status.json')),
    members: await loadNDJSON(path.join(DATA, 'members.ndjson')),
    events: await loadNDJSON(path.join(DATA, 'events.ndjson')),
    snapshots: await loadNDJSON(path.join(DATA, 'snapshots.ndjson')),
  });

  const out = path.join(DOCS, 'stats');
  writeJSON(path.join(out, 'status.json'), payloads.status, { pretty: true });
  writeTextIfChanged(
    path.join(out, 'members.json'),
    `{"members":[\n${payloads.members.map((r) => JSON.stringify(r)).join(',\n')}\n]}\n`
  );

  const { hashes = {} } = readJSON(path.join(DATA, 'avatars.json'), {});
  const pictures = payloads.members.filter(([id]) => hashes[id]).map(([id]) => `"${id}":"${hashes[id]}"`);
  writeTextIfChanged(path.join(out, 'avatars.json'), `{\n${pictures.join(',\n')}\n}\n`);

  // The previous version of the site read docs/data/, which nothing uses any more.
  fs.rmSync(path.join(DOCS, 'data'), { recursive: true, force: true });

  console.log(`Built the site: ${payloads.members.length} people, ${payloads.status.roles.length} ranks, `
    + `${payloads.status.hiddenPeople} hidden.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
