/**
 * Looks up profile pictures. Roblox no longer has a fixed address per person: you ask
 * for the current one, and it stays valid for 30 days. Everyone, people who left
 * included, is looked up again every few days, and newcomers on the check that finds them.
 */
import { RobloxClient } from './roblox.mjs';
import { readJSON, writeJSON } from './store.mjs';

const API = process.env.RGS_API_BASE || 'https://thumbnails.roblox.com';
const REFRESH_MS = 3 * 86400000;
/** The only part of the address that differs between people. */
const HASH = /^https:\/\/tr\.rbxcdn\.com\/30DAY-AvatarHeadshot-([0-9A-F]{32})-Png\/100\/100\/AvatarHeadshot\/Webp\/noFilter$/;

/** @returns {Promise<boolean>} whether the file changed */
export async function updateAvatars(file, ids, now, options, log) {
  const saved = readJSON(file, { refreshedAt: 0, hashes: {} });
  const refresh = now - saved.refreshedAt >= REFRESH_MS;
  // 0 means "Roblox has no picture", so we don't ask again on every check.
  const wanted = refresh ? ids : ids.filter((id) => saved.hashes[id] === undefined);
  if (!wanted.length) return false;

  const client = new RobloxClient({ ...options, giveUpAfterMs: 2 * 60000, maxRetries: Math.min(options?.maxRetries ?? 2, 2), minRequestGapMs: Math.min(options?.minRequestGapMs ?? 500, 500) });
  const hashes = refresh ? {} : { ...saved.hashes };
  let found = 0;
  let answered = 0;
  try {
    for (let i = 0; i < wanted.length; i += 100) {
      const page = await client.request(
        `${API}/v1/users/avatar-headshot?userIds=${wanted.slice(i, i + 100).join(',')}&size=100x100&format=Webp&isCircular=false`
      );
      for (const { targetId, state, imageUrl } of page?.data || []) {
        const hash = HASH.exec(imageUrl || '')?.[1];
        if (state !== 'Pending') answered++;
        if (hash) { hashes[targetId] = hash; found++; }
        else if (state !== 'Pending') hashes[targetId] = 0;
      }
    }
  } catch (err) {
    log.log(`  avatars unavailable this time (harmless): ${err.message}`);
    return false;
  }
  // Not one picture for the whole group means Roblox changed something: keep the old ones.
  if (refresh ? !found : !answered) return false;
  log.log(`  avatars: ${found} of ${wanted.length} found`);
  writeJSON(file, { refreshedAt: refresh ? now : saved.refreshedAt, hashes }, { pretty: true });
  return true;
}
