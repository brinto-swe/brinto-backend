import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { MongoServerError, ObjectId } from 'mongodb';
import { createApp } from '../src/app.js';

async function fixture(t, { secure = false, race = false, enabled = true, concurrentDelete = false } = {}) {
  const publicOrigin = secure ? 'https://example.test' : 'http://localhost:3000';
  const config = { publicOrigin, secret: 'auth-fixture-secret' };
  if (enabled) config.reactionCookieSecret = 'independent-reaction-fixture-secret';
  const ids = Object.fromEntries(['published', 'draft', 'archived', 'hidden', 'future'].map((status) => [status, new ObjectId()]));
  const docs = new Map();
  let duplicateRetries = 0;
  const posts = {
    async findOne(filter, { projection }) {
      assert.deepEqual(projection, { _id: 1 });
      assert.equal(filter.status, 'published');
      assert.equal(filter.visibility, 'public');
      assert.ok(filter.publishedAt.$lte instanceof Date);
      return ids.published.equals(filter._id) ? { _id: ids.published } : null;
    },
  };
  const key = ({ postId, visitorId }) => `${postId}:${visitorId}`;
  const reactions = {
    async updateOne(filter, update, options) {
      assert.equal(options.upsert, true);
      assert.match(filter.visitorId, /^[A-Za-z0-9_-]{43}$/);
      if (race && duplicateRetries === 0) {
        duplicateRetries++;
        docs.set(key(filter), { ...filter, type: 'like' });
        throw new MongoServerError({ code: 11000, keyPattern: { postId: 1, visitorId: 1 } });
      }
      docs.set(key(filter), { ...filter, type: update.$set.type });
    },
    async deleteOne(filter) {
      docs.delete(key(filter));
      if (concurrentDelete) docs.set(key(filter), { ...filter, type: 'love' });
    },
    aggregate([match, group]) {
      const { postId, type } = match.$match;
      const visitorId = group.$group.own.$max.$cond[0].$eq[1];
      const counts = new Map();
      for (const row of docs.values()) {
        if (!row.postId.equals(postId) || !type.$in.includes(row.type)) continue;
        const summary = counts.get(row.type) ?? { _id: row.type, count: 0, own: 0 };
        summary.count++;
        if (row.visitorId === visitorId) summary.own = 1;
        counts.set(row.type, summary);
      }
      return { toArray: async () => [...counts.values()] };
    },
  };
  const app = createApp({ config, database: { collections: { posts, reactions } }, auth: {} });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function call({ id = ids.published, method = 'GET', cookie, body, requestOrigin = publicOrigin } = {}) {
    const response = await fetch(`${origin}/api/posts/${id}/reactions`, {
      method,
      headers: { ...(requestOrigin !== null && { Origin: requestOrigin }),
        ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const raw = response.headers.get('set-cookie');
    return {
      status: response.status, data: await response.json(), raw, cookie: raw?.split(';')[0],
      retryAfter: response.headers.get('Retry-After'),
    };
  }
  return { call, ids, docs, retries: () => duplicateRetries };
}

const summary = (like = 0, love = 0, helpful = 0, currentReaction = null) =>
  ({ counts: { like, love, helpful }, total: like + love + helpful, currentReaction });
const put = (call, cookie, type) => call({ method: 'PUT', cookie, body: { type } });

test('anonymous visitors get private signed cookies, one reaction, and stable counts across reloads', async (t) => {
  const { call, docs } = await fixture(t, { secure: true });
  assert.equal((await put(call, undefined, 'like')).status, 428);
  assert.equal(docs.size, 0);
  const first = await call();
  assert.deepEqual(first.data, summary());
  assert.match(first.raw, /^__Host-brinto-reaction-visitor=/);
  assert.match(first.raw, /; HttpOnly/);
  assert.match(first.raw, /; Path=\//);
  assert.match(first.raw, /; Secure/);
  assert.match(first.raw, /; SameSite=Lax/);
  assert.ok(!/; Domain=/.test(first.raw));
  const second = await call();
  assert.notEqual(first.cookie, second.cookie);

  assert.deepEqual((await put(call, first.cookie, 'like')).data, summary(1, 0, 0, 'like'));
  assert.deepEqual((await put(call, first.cookie, 'like')).data, summary(1, 0, 0, 'like'));
  const reload = await call({ cookie: first.cookie });
  assert.equal(reload.raw, null);
  assert.deepEqual(reload.data, summary(1, 0, 0, 'like'));
  assert.deepEqual((await put(call, second.cookie, 'helpful')).data, summary(1, 0, 1, 'helpful'));
  assert.deepEqual((await put(call, first.cookie, 'love')).data, summary(0, 1, 1, 'love'));
  assert.equal(docs.size, 2);
  const dbVisitor = [...docs.values()][0].visitorId;
  assert.ok(!first.raw.includes(dbVisitor));
  assert.deepEqual((await call({ method: 'DELETE', cookie: first.cookie })).data, summary(0, 0, 1));
  assert.deepEqual((await call({ method: 'DELETE', cookie: first.cookie })).data, summary(0, 0, 1));
  assert.deepEqual((await call({ cookie: second.cookie })).data, summary(0, 0, 1, 'helpful'));
});

test('rejects tampering, invalid requests, nonpublic posts and untrusted mutation origins', async (t) => {
  const { call, ids, docs } = await fixture(t);
  const { cookie } = await call();
  const bad = cookie.slice(0, -1) + (cookie.endsWith('a') ? 'b' : 'a');
  assert.equal((await put(call, bad, 'like')).status, 428);
  assert.notEqual((await call({ cookie: bad })).cookie, cookie);
  assert.equal((await put(call, cookie, 'laugh')).status, 422);
  assert.equal((await call({ method: 'PUT', cookie, body: { type: 'like', visitorId: 'spoofed' } })).status, 422);
  assert.equal((await call({ id: 'not-an-id' })).status, 400);
  assert.equal((await call({ method: 'PUT', cookie, requestOrigin: 'https://other.test', body: { type: 'like' } })).status, 403);
  assert.equal((await call({ method: 'DELETE', cookie, requestOrigin: null })).status, 403);
  for (const id of [ids.draft, ids.archived, ids.hidden, ids.future, new ObjectId()]) {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const response = await call({ id, method, cookie, ...(method === 'PUT' && { body: { type: 'like' } }) });
      assert.equal(response.status, 404);
      assert.equal(response.raw, null);
    }
  }
  assert.equal(docs.size, 0);
});

test('concurrent upserts retry unique-key races and one visitor cannot exceed the write limit', async (t) => {
  const { call, docs, retries } = await fixture(t, { race: true });
  const { cookie } = await call();
  const responses = await Promise.all(['like', 'love', 'helpful'].map((type) => put(call, cookie, type)));
  assert.ok(responses.every(({ status }) => status === 200));
  assert.equal(retries(), 1);
  assert.equal(docs.size, 1);
  const { data } = await call({ cookie });
  assert.equal(Object.values(data.counts).reduce((a, b) => a + b), 1);
  for (let index = 0; index < 17; index++) assert.equal((await put(call, cookie, 'love')).status, 200);
  const limited = await call({ method: 'DELETE', cookie });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.retryAfter) >= 1);
  assert.equal(docs.size, 1);
  const other = await call();
  assert.equal((await put(call, other.cookie, 'like')).status, 200);
});

test('requires a dedicated signing key and rejects cookies signed with the owner-auth secret', async (t) => {
  const disabled = await fixture(t, { enabled: false });
  assert.equal((await disabled.call()).status, 503);
  assert.equal((await disabled.call()).raw, null);
  const { call, docs } = await fixture(t);
  const issued = await call();
  const [cookie, token] = issued.cookie.split(/=|\./);
  const oldSignature = createHmac('sha256', 'auth-fixture-secret')
    .update('brinto:reactions:cookie:v1:').update(token).digest('base64url');
  const oldCookie = `${cookie}=${token}.${oldSignature}`;
  assert.equal((await put(call, oldCookie, 'like')).status, 428);
  const replacement = await call({ cookie: oldCookie });
  assert.notEqual(replacement.cookie, issued.cookie);
  assert.deepEqual(replacement.data, summary());
  assert.equal(docs.size, 0);
});

test('DELETE acknowledges removal even if a later write is reflected in the totals', async (t) => {
  const { call } = await fixture(t, { concurrentDelete: true });
  const { cookie } = await call();
  await put(call, cookie, 'like');
  assert.deepEqual((await call({ method: 'DELETE', cookie })).data, summary(0, 1, 0));
  assert.deepEqual((await call({ cookie })).data, summary(0, 1, 0, 'love'));
});
