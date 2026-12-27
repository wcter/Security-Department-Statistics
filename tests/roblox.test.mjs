/** The Roblox client against a server that misbehaves at the network level. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { RobloxClient } from '../scripts/lib/roblox.mjs';

const answer = (body, status = '200 OK', extra = '') => `HTTP/1.1 ${status}\r\ncontent-length: ${body.length}\r\nconnection: close\r\n${extra}\r\n${body}`;
const HALF = 'HTTP/1.1 200 OK\r\ncontent-length: 500\r\n\r\n{"v":';
const FAST = { maxRetries: 3, requestTimeoutMs: 200, baseBackoffMs: 1, maxBackoffMs: 5, minRequestGapMs: 0 };

/** The first `times` requests get the bad treatment, everything after that a good answer. */
async function against(bad, times, use) {
  const sockets = new Set();
  let asked = 0;
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on('error', () => {});
    s.once('data', () => (asked++ < times ? bad(s) : s.end(answer('{"v":1}'))));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await use(`http://127.0.0.1:${server.address().port}/`, () => asked);
  } finally {
    sockets.forEach((s) => s.destroy());
    server.close();
  }
}

for (const [name, bad] of Object.entries({
  'a dropped connection': (s) => s.destroy(),
  'no answer at all': () => {},
  'an answer that stalls halfway': (s) => s.write(HALF),
  'an answer cut off halfway': (s) => s.end(HALF),
  'an empty page': (s) => s.end(answer('')),
  'an HTML error page with status 200': (s) => s.end(answer('<html>Down</html>')),
  'a passing 403': (s) => s.end(answer('', '403 Forbidden')),
  'a rate limit asking for an hour': (s) => s.end(answer('', '429 Too Many Requests', 'retry-after: 3600\r\n')),
})) {
  test(`${name} is tried again`, () => against(bad, 2, async (url, asked) => {
    assert.deepEqual(await new RobloxClient(FAST).request(url), { v: 1 });
    assert.equal(asked(), 3);
  }));
}

test('a rate limit is counted, and waited out for as long as Roblox asks, within limits', () => against(
  (s) => s.end(answer('', '429 Too Many Requests', 'retry-after: 3600\r\n')), 1,
  async (url) => {
    const client = new RobloxClient({ ...FAST, maxBackoffMs: 150 });
    const started = Date.now();
    await client.request(url);
    assert.ok(Date.now() - started >= 149);
    assert.equal(client.stats.rateLimited, 1);
  },
));

test('it gives up after the last try, or when time runs out, and a 404 is an answer', async () => {
  const down = (s) => s.end(answer('', '500 Down'));
  await against(down, 99, async (url, asked) => {
    await assert.rejects(new RobloxClient(FAST).request(url), /HTTP 500 after 4 attempts/);
    assert.equal(asked(), 4);
    await assert.rejects(new RobloxClient({ ...FAST, maxRetries: 1e6, giveUpAfterMs: 100 }).request(url), /Out of time/);
  });
  await against((s) => s.end(answer('', '404 Not Found')), 1, async (url) => assert.equal(await new RobloxClient(FAST).request(url), null));
});
