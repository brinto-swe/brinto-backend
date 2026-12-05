import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../src/app.js';

const first = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const second = Buffer.from('%PDF-1.5\n2 0 obj\n<<>>\nendobj\n%%EOF\n');

test('owner PDF lifecycle publishes only enabled documents and serves the latest view and download', async (t) => {
  const records = new Map();
  const site = 'http://localhost:3000';
  const ownerEmail = 'owner@example.test';
  const matches = (record, filter) => record && Object.entries(filter).every(([key, value]) => record[key] === value);
  const portfolioSettings = {
    async findOne(filter) {
      const record = records.get(filter._id);
      return matches(record, filter) ? record : null;
    },
    async findOneAndUpdate({ _id }, { $set, $setOnInsert }) {
      const record = { _id, ...(records.get(_id) ?? $setOnInsert), ...$set };
      records.set(_id, record);
      return record;
    },
    async updateOne(filter, { $set }) {
      const record = records.get(filter._id);
      if (!matches(record, filter)) return { matchedCount: 0 };
      Object.assign(record, $set);
      return { matchedCount: 1 };
    },
    async deleteOne({ _id }) { return { deletedCount: Number(records.delete(_id)) }; },
  };
  const app = createApp({
    config: { ownerEmail, publicOrigin: site },
    database: { collections: { portfolioSettings } },
    auth: { api: { async getSession({ headers }) {
      const identity = headers.get('cookie');
      return identity ? { session: { expiresAt: new Date(Date.now() + 60_000) },
        user: { id: 'fixture', email: identity === 'owner=yes' ? ownerEmail : 'guest@example.test', emailVerified: true } } : null;
    } } },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const root = `http://127.0.0.1:${server.address().port}`;
  const request = (path, options) => fetch(root + path, options);
  const owner = '/api/admin/documents';
  const publicPath = '/api/documents';
  const headers = { Cookie: 'owner=yes', Origin: site };
  const upload = (body, name, extra = {}) => request(owner + '/cv', {
    method: 'PUT', body, headers: { ...headers, 'Content-Type': 'application/pdf', 'X-Document-Filename': encodeURIComponent(name), ...extra },
  });
  const enable = (enabled) => request(owner + '/cv', {
    method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
  });

  assert.equal((await request(owner)).status, 401);
  assert.equal((await upload(first, 'CV.pdf', { Cookie: 'owner=no' })).status, 403);
  assert.equal((await upload(first, 'CV.pdf', { Origin: 'https://wrong.example' })).status, 403);
  assert.deepEqual((await (await request(publicPath)).json()).documents, { resume: null, cv: null });
  assert.equal((await upload(Buffer.from('Not PDF'), 'CV.pdf')).status, 422);
  assert.equal((await upload(first, '../CV.pdf')).status, 422);
  assert.equal((await upload(Buffer.alloc(1024 * 1024 + 1), 'CV.pdf')).status, 413);
  assert.equal((await upload(first, 'CV.pdf')).status, 200);
  assert.equal((await request(publicPath + '/cv/view')).status, 404);
  assert.equal((await request(owner + '/cv/view', { headers })).status, 200);
  assert.equal((await enable(true)).status, 200);
  const view = await request(publicPath + '/cv/view');
  assert.equal(view.headers.get('cache-control'), 'no-store');
  assert.equal(view.headers.get('content-type'), 'application/pdf');
  assert.match(view.headers.get('content-disposition'), /^inline/);
  assert.deepEqual(Buffer.from(await view.arrayBuffer()), first);
  const replacement = await (await upload(second, 'Résumé 2026.pdf')).json();
  assert.equal(replacement.item.enabled, true);
  const download = await request(publicPath + '/cv/download');
  assert.match(download.headers.get('content-disposition'), /^attachment;.*filename\*=UTF-8''R%C3%A9sum%C3%A9%202026\.pdf$/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), second);
  const list = (await (await request(publicPath)).json()).documents.cv;
  assert.deepEqual(Object.keys(list).sort(), ['mimeType', 'name', 'size', 'updatedAt']);
  assert.equal(list.name, 'Résumé 2026.pdf');
  assert.equal((await enable(false)).status, 200);
  assert.equal((await request(publicPath + '/cv/download')).status, 404);
  assert.equal((await request(owner + '/cv', { method: 'DELETE', headers })).status, 204);
  assert.equal((await request(owner + '/cv/view', { headers })).status, 404);
});

