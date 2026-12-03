import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import sharp from 'sharp';
import { createApp } from '../src/app.js';

test('owner uploads and persists transparent education logos without altering degree records or old assets', async (t) => {
  const origin = 'http://localhost:3000';
  const ownerEmail = 'owner@example.test';
  const records = [
    { _id: new ObjectId(), institution: 'Yangzhou University', degree: 'Master of Engineering', current: true, displayOrder: 0 },
    { _id: new ObjectId(), institution: 'Yangzhou University', degree: 'Bachelor of Engineering in Software Engineering', current: false, displayOrder: 1 },
    { _id: new ObjectId(), institution: 'Private institution', degree: 'Private degree', status: 'draft' },
  ].map((record) => ({ status: 'published', visibility: 'public', ...record }));
  const original = records.map((record) => ({ ...record }));
  const assets = [];
  const matches = (record, filter) => Object.entries(filter).every(([key, value]) =>
    value instanceof ObjectId ? value.equals(record[key]) : record[key] === value
  );

  const database = { collections: {
    education: {
      find(filter) {
        return { sort: () => ({ toArray: async () => records.filter((record) => matches(record, filter)) }) };
      },
      async findOneAndUpdate(filter, update) {
        const record = records.find((candidate) => matches(candidate, filter));
        if (!record) return null;
        if (update.$set) Object.assign(record, update.$set);
        if (update.$unset) delete record.logo;
        return record;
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
  const target = `/admin/education/${records[0]._id}/logo`;
  const patch = (body, headers = ownerHeaders, path = target) => fetch(endpoint + path, {
    method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  assert.equal((await patch({ assetId: null }, {})).status, 401);
  assert.equal((await patch({ assetId: null }, { ...ownerHeaders, Cookie: 'test=guest' })).status, 403);
  assert.equal((await patch({ assetId: null }, { ...ownerHeaders, Origin: 'https://invalid.example' })).status, 403);
  assert.equal((await patch({ assetId: null, degree: 'Injected' })).status, 400);
  assert.equal((await patch({ assetId: null }, ownerHeaders, '/admin/education/invalid/logo')).status, 400);
  assert.equal((await patch({ assetId: null }, ownerHeaders, `/admin/education/${records[2]._id}/logo`)).status, 404);
  assert.equal((await patch({ assetId: new ObjectId().toHexString() })).status, 422);

  for (const format of ['png', 'webp']) {
    const bytes = await sharp({
      create: { width: 8, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).toFormat(format).toBuffer();
    const form = new FormData();
    form.set('purpose', 'education-logo');
    form.set('image', new Blob([bytes], { type: `image/${format}` }), `logo.${format}`);
    const upload = await fetch(endpoint + '/admin/media/images', { method: 'POST', headers: ownerHeaders, body: form });
    assert.equal(upload.status, 201);
    const uploaded = await upload.json();
    const save = await patch({ assetId: uploaded.assetId });
    assert.equal(save.status, 200);
    assert.equal(save.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await save.json()).item.logo, uploaded);

    const reload = await fetch(endpoint + '/admin/education', { headers: ownerHeaders });
    assert.deepEqual((await reload.json()).items[0].logo, uploaded);

    const publicResponse = await fetch(endpoint + '/education');
    assert.equal(publicResponse.headers.get('cache-control'), 'no-store');
    const { items } = await publicResponse.json();
    assert.deepEqual(items.map((item) => item.degree), original.slice(0, 2).map((item) => item.degree));
    assert.deepEqual(items[0].logo, { imageUrl: uploaded.imageUrl, width: 8, height: 4 });
    assert.equal(items[1].logo, null);
  }

  const removed = await patch({ assetId: null });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).item.logo, null);
  assert.equal((await (await fetch(endpoint + '/education')).json()).items[0].logo, null);
  assert.deepEqual(records, original);
  assert.equal(assets.length, 2);
});
