import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import sharp from 'sharp';
import { createApp } from '../src/app.js';

test('unified Education CRUD uses one collection, preserves legacy records and validates logo ownership', async (t) => {
  const origin = 'http://localhost:3000';
  const ownerEmail = 'owner@example.test';
  const existing = [
    { _id: new ObjectId(), institution: 'Yangzhou University', degree: 'Master of Engineering', current: true, displayOrder: 0, description: 'Research' },
    { _id: new ObjectId(), institution: 'Yangzhou University', degree: 'Bachelor of Engineering in Software Engineering', current: false, displayOrder: 1 },
  ].map((record) => ({ status: 'published', visibility: 'public', ...record }));
  const draft = { _id: new ObjectId(), institution: 'Private', degree: 'Draft', status: 'draft', visibility: 'private', displayOrder: 2 };
  const original = [...existing, draft];
  const records = original.map((record) => ({ ...record }));
  const assets = [];
  const matches = (record, filter) => Object.entries(filter).every(([key, value]) => {
    if (value instanceof ObjectId) return value.equals(record[key]);
    if (value instanceof Date) return record[key]?.getTime() === value.getTime();
    if (value?.$exists === false) return !Object.hasOwn(record, key);
    return record[key] === value;
  });

  const database = { collections: {
    education: {
      find(filter) {
        return { sort: () => ({ toArray: async () => records.filter((record) => matches(record, filter)) }) };
      },
      async findOne(filter, options) {
        const found = records.filter((record) => matches(record, filter));
        return options?.sort ? found.sort((a, b) => b.displayOrder - a.displayOrder)[0] : found[0];
      },
      async insertOne(record) { records.push(record); },
      async findOneAndUpdate(filter, update) {
        const record = records.find((candidate) => matches(candidate, filter));
        if (!record) return null;
        Object.assign(record, update.$set);
        for (const field of Object.keys(update.$unset ?? {})) delete record[field];
        return record;
      },
      async deleteOne(filter) {
        const index = records.findIndex((record) => matches(record, filter));
        if (index < 0) return { deletedCount: 0 };
        records.splice(index, 1);
        return { deletedCount: 1 };
      },
    },
    mediaAssets: {
      async insertOne(document) { assets.push(document); },
      async findOne(filter) { return assets.find((record) => matches(record, filter)); },
    },
  } };
  const auth = { api: { async getSession({ headers }) {
    const cookie = headers.get('cookie');
    return cookie && {
      user: { id: 'owner', email: cookie === 'test=owner' ? ownerEmail : 'guest@example.test', emailVerified: true },
      session: { expiresAt: new Date(Date.now() + 60_000) },
    };
  } } };
  const mediaFetch = async (_url, { body }) => {
    const image = body.get('image');
    const decoder = sharp(Buffer.from(await image.arrayBuffer()));
    assert.equal((await decoder.metadata()).hasAlpha, true);
    assert.ok((await decoder.extractChannel('alpha').raw().toBuffer()).every((value) => value === 0));
    return Response.json({ success: true, data: { id: 'fixture', url: `https://i.ibb.co/fixture/logo-${assets.length}.webp`, delete_url: 'private' } });
  };
  const config = { ownerEmail, publicOrigin: origin, imgBBKey: 'fixture-key' };
  const server = createApp({ auth, database, config, mediaFetch }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/api`;
  const ownerHeaders = { Cookie: 'test=owner', Origin: origin };
  const ownerPath = '/admin/education';
  const request = (method, path, body, headers = ownerHeaders) => fetch(endpoint + path, {
    method, headers: { ...headers, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  const list = async (owner = false) => {
    const result = await request('GET', owner ? ownerPath : '/education');
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    return (await result.json()).items;
  };
  const uploadLogo = async (format) => {
    const bytes = await sharp({
      create: { width: 8, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).toFormat(format).toBuffer();
    const form = new FormData();
    form.set('purpose', 'education-logo');
    form.set('image', new Blob([bytes], { type: `image/${format}` }), `logo.${format}`);
    const result = await fetch(endpoint + '/admin/media/images', { method: 'POST', headers: ownerHeaders, body: form });
    assert.equal(result.status, 201);
    return result.json();
  };

  assert.equal((await list(true)).length, 3);
  assert.equal((await list()).length, 2);
  const input = { institution: 'Test University', degree: 'Test Degree', department: 'Engineering', start: '2024-01',
    end: '2025-01', current: false, description: 'Test description', research: 'Test research' };
  const originalPath = `${ownerPath}/${existing[0]._id}`;
  for (const [method, path, body] of [['POST', ownerPath, input], ['PATCH', originalPath, input], ['DELETE', originalPath]]) {
    assert.equal((await request(method, path, body, {})).status, 401);
    assert.equal((await request(method, path, body, { ...ownerHeaders, Cookie: 'test=guest' })).status, 403);
    assert.equal((await request(method, path, body, { ...ownerHeaders, Origin: 'https://invalid.example' })).status, 403);
  }
  for (const changes of [{ institution: ' ' }, { degree: null }, { end: '2023-01' }, { start: '2024-13' },
    { current: 'true' }, { current: true }, { research: 'x'.repeat(2001) }, { displayOrder: -4 },
    { visibility: 'private' }, { logo: { imageUrl: 'https://example.test' } }, { assetId: 'invalid' }]) {
    assert.equal((await request('POST', ownerPath, { ...input, ...changes })).status, 400);
  }
  assert.equal((await request('DELETE', `${ownerPath}/invalid`)).status, 400);

  const unrelatedAsset = { _id: new ObjectId(), ownerId: 'someone-else', purpose: 'education-logo' };
  assets.push(unrelatedAsset);
  assert.equal((await request('POST', ownerPath, { ...input, assetId: unrelatedAsset._id.toHexString() })).status, 422);
  const first = await uploadLogo('png');
  const created = await request('POST', ownerPath, { ...input, assetId: first.assetId });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const { item } = await created.json();
  const path = `${ownerPath}/${item.id}`;
  assert.deepEqual(item.logo, first);
  assert.equal(item.status, 'published');
  assert.deepEqual((await list(true)).at(-1), item);
  const publicItem = (await list()).at(-1);
  assert.equal(publicItem.id, item.id);
  assert.equal(publicItem.research, input.research);
  assert.deepEqual(publicItem.logo, { imageUrl: first.imageUrl, width: 8, height: 4 });
  assert.ok(!('status' in publicItem) && !('visibility' in publicItem));
  assert.deepEqual(records.slice(0, 3), original);

  const edit = await request('PATCH', path, { description: 'Edited', current: true });
  assert.equal(edit.status, 200);
  assert.equal((await edit.json()).item.description, 'Edited');
  assert.equal((await list()).at(-1).end, '');
  assert.deepEqual((await list(true)).at(-1).logo, first);

  const second = await uploadLogo('webp');
  assert.equal((await request('PATCH', path, { assetId: unrelatedAsset._id.toHexString() })).status, 422);
  assert.equal((await request('PATCH', path, { assetId: second.assetId })).status, 200);
  assert.deepEqual((await list(true)).at(-1).logo, second);
  assert.equal((await request('PATCH', path, { assetId: null })).status, 200);
  assert.equal((await list()).at(-1).logo, null);
  assert.equal((await request('DELETE', path)).status, 204);
  assert.equal((await request('DELETE', path)).status, 404);
  assert.equal((await request('PATCH', path, { description: 'Another edit' })).status, 404);
  assert.equal((await list()).length, 2);
  assert.deepEqual(records, original);
  assert.equal(assets.length, 3);
});
