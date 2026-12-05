import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ObjectId } from 'mongodb';
import { createApp } from '../src/app.js';

export function memoryCollection(initial = []) {
  const rows = [...initial];
  const matches = (row, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return value.some((part) => matches(row, part));
    if (value instanceof RegExp) return value.test(row[key] ?? '');
    if (value instanceof ObjectId) return value.equals(row[key]);
    return row[key] === value;
  });
  return {
    rows,
    async findOne(filter) { return rows.find((row) => matches(row, filter)) ?? null; },
    async countDocuments(filter = {}) { return rows.filter((row) => matches(row, filter)).length; },
    async insertOne(doc) {
      const _id = new ObjectId();
      rows.push({ ...doc, _id });
      return { insertedId: _id };
    },
    async findOneAndUpdate(filter, update, options) {
      let row = await this.findOne(filter);
      if (!row && options.upsert) {
        row = { ...filter, ...update.$setOnInsert };
        rows.push(row);
      }
      return row ? Object.assign(row, update.$set) : null;
    },
    async deleteOne(filter) {
      const index = rows.findIndex((row) => matches(row, filter));
      if (index < 0) return { deletedCount: 0 };
      rows.splice(index, 1);
      return { deletedCount: 1 };
    },
    find(filter, { projection } = {}) {
      let result = rows.filter((row) => matches(row, filter)).map((row) => {
        const copy = { ...row };
        for (const [key, included] of Object.entries(projection ?? {})) if (!included) delete copy[key];
        return copy;
      });
      return {
        sort(order) {
          result.sort((a, b) => Object.entries(order).reduce((cmp, [key, dir]) =>
            cmp || dir * (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0), 0));
          return this;
        },
        skip(n) { result = result.slice(n); return this; },
        limit(n) { result = result.slice(0, n); return this; },
        async toArray() { return result; },
      };
    },
  };
}

export function fixture(publicOrigin) {
  const ownerEmail = 'owner@example.test';
  const image = {
    _id: new ObjectId(), ownerId: 'fixture-owner', purpose: 'profile', imageUrl: 'https://i.ibb.co/sample/test.png',
    width: 160, height: 90, mimeType: 'image/png', fileSize: 123, providerImageId: 'private',
  };
  const collections = {
    portfolioSettings: memoryCollection([{ _id: 'public-document:cv', enabled: true }]),
    messages: memoryCollection(),
    mediaAssets: memoryCollection([image]),
    projects: memoryCollection(), posts: memoryCollection(), education: memoryCollection(), certifications: memoryCollection(),
  };
  const auth = { api: { async getSession({ headers }) {
    const cookie = headers.get('cookie');
    if (!cookie) return null;
    return {
      session: { expiresAt: new Date(Date.now() + 60_000) },
      user: { id: 'fixture-owner', email: cookie.includes('fixture=owner') ? ownerEmail : 'visitor@example.test', emailVerified: true },
    };
  } } };
  return { image, collections, app: createApp({ config: { publicOrigin, ownerEmail, secret: 'fixture-only' }, database: { collections, ping: async () => {} }, auth }) };
}

test('profile allowlist, owner and origin enforcement, validated asset and independent partial updates', async (t) => {
  const { call, image, collections } = await setup(t);
  assert.equal((await call('/api/admin/profile')).status, 401);
  assert.equal((await call('/api/admin/profile', 'GET', undefined, 'visitor')).status, 403);
  assert.equal((await call('/api/admin/profile', 'PATCH', { name: 'Test' }, 'owner', 'https://elsewhere.test')).status, 403);
  for (const patch of [{ github: 'javascript:alert(1)' }, { github: 'http://example.test' }, { email: 'x@example.test?cc=y' }, { phone: 'abc' }, { ownerEmail: 'secret@example.test' }, { image: { assetId: String(new ObjectId()) } }]) {
    assert.equal((await call('/api/admin/profile', 'PATCH', patch, 'owner')).status, 422);
  }
  const saved = await call('/api/admin/profile', 'PATCH', {
    name: '  Fixture Name ', email: 'PUBLIC@EXAMPLE.TEST', image: { assetId: String(image._id) }, github: 'https://example.test/me',
  }, 'owner');
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).profile.image.assetId, String(image._id));
  assert.equal((await call('/api/admin/profile', 'PATCH', { phone: '+1 555 010 1234' }, 'owner')).status, 200);
  const response = await call('/api/profile');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { profile } = await response.json();
  assert.equal(profile.name, 'Fixture Name');
  assert.equal(profile.email, 'public@example.test');
  assert.equal(profile.phone, '+1 555 010 1234');
  assert.equal(profile.github, 'https://example.test/me');
  assert.deepEqual(profile.image, { imageUrl: image.imageUrl, width: 160, height: 90, mimeType: 'image/png', fileSize: 123 });
  assert.equal(profile.ownerEmail, undefined);
  assert.deepEqual(await collections.portfolioSettings.findOne({ _id: 'public-document:cv' }), { _id: 'public-document:cv', enabled: true });
  await call('/api/admin/profile', 'PATCH', { image: null, github: '' }, 'owner');
  assert.equal((await (await call('/api/profile')).json()).profile.image, null);
});

test('contact validates, rate limits and stores normalized text; owner inbox supports search, pagination and lifecycle', async (t) => {
  const { call, collections } = await setup(t);
  const url = '/api/contact';
  const form = { name: '  Fixture Sender ', email: 'CONTACT@EXAMPLE.TEST', subject: ' [Question] ', message: ' first\r\nsecond ' };
  assert.equal((await call(url, 'POST', form, undefined, 'https://elsewhere.test')).status, 403);
  for (const patch of [{ website: 'spam' }, { email: 'invalid' }, { message: ' ' }, { name: 'a'.repeat(101) }, { read: true }]) {
    assert.equal((await call(url, 'POST', { ...form, ...patch })).status, 422);
  }
  assert.equal(collections.messages.rows.length, 0);
  for (let n = 0; n < 3; n++) {
    const response = await call(url, 'POST', form);
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { received: true });
  }
  const limit = await call(url, 'POST', form);
  assert.equal(limit.status, 429);
  assert.ok(Number(limit.headers.get('retry-after')) > 0);
  for (let n = 0; n < 12; n++) await call(url, 'POST', { ...form, email: `sender${n}@example.test`, subject: 'Another enquiry' });
  const inbox = '/api/admin/messages';
  assert.equal((await call(inbox)).status, 401);
  assert.equal((await call(inbox + '/summary', 'GET', undefined, 'visitor')).status, 403);
  const page = await (await call(inbox + '?page=2', 'GET', undefined, 'owner')).json();
  assert.equal(page.total, 15);
  assert.equal(page.items.length, 3);
  assert.equal(page.items[0].message, undefined);
  const search = await (await call(inbox + '?q=%5BQuestion%5D', 'GET', undefined, 'owner')).json();
  assert.equal(search.total, 3);
  const item = inbox + '/' + search.items[0].id;
  assert.equal((await call(item + 'x', 'GET', undefined, 'owner')).status, 422);
  const detail = (await (await call(item, 'GET', undefined, 'owner')).json()).message;
  assert.equal(detail.name, 'Fixture Sender');
  assert.equal(detail.email, 'contact@example.test');
  assert.equal(detail.message, 'first\nsecond');
  assert.equal((await call(item, 'PATCH', { read: true }, 'visitor')).status, 403);
  assert.equal((await call(item, 'PATCH', { read: true }, 'owner', 'https://elsewhere.test')).status, 403);
  assert.equal((await call(item, 'PATCH', { subject: 'Tampered' }, 'owner')).status, 422);
  await call(item, 'PATCH', { read: true, archived: true }, 'owner');
  const summary = await (await call(inbox + '/summary', 'GET', undefined, 'owner')).json();
  assert.equal(summary.total, 15);
  assert.equal(summary.unread, 14);
  assert.equal(summary.recent.length, 5);
  const archive = await (await call(inbox + '?status=archived', 'GET', undefined, 'owner')).json();
  assert.equal(archive.total, 1);
  await call(item, 'PATCH', { archived: false, read: false }, 'owner');
  assert.equal((await call(item, 'DELETE', undefined, 'owner')).status, 204);
  assert.equal((await call(item, 'GET', undefined, 'owner')).status, 404);
});

async function setup(t) {
  const origin = 'https://portfolio.example.test';
  const state = fixture(origin);
  const server = state.app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  return { ...state, call(path, method = 'GET', body, actor, requestOrigin = origin) {
    return fetch(base + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Origin: requestOrigin, ...(actor && { Cookie: `fixture=${actor}` }), ...(body && { 'Content-Type': 'application/json' }) },
    });
  } };
}

test('hero banners save and clear independently of the profile avatar', async (t) => {
  const { call, image, collections } = await setup(t);
  const first = { ...image, _id: new ObjectId(), purpose: 'hero-banner' };
  const second = { ...first, _id: new ObjectId(), imageUrl: 'https://i.ibb.co/test/second.png' };
  const third = { ...first, _id: new ObjectId(), imageUrl: 'https://i.ibb.co/test/third.png' };
  const playlist = [first, second, third];
  collections.mediaAssets.rows.push(...playlist);
  const ref = (record) => ({ assetId: String(record._id) });
  const update = (body) => call('/api/admin/profile', 'PATCH', body, 'owner');

  assert.equal((await update({ heroImages: [ref(image)] })).status, 422);
  assert.equal((await update({ image: ref(first) })).status, 422);
  const saved = await update({ image: ref(image), heroImages: playlist.map(ref) });
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).profile.heroImages.map((item) => item.assetId), playlist.map((item) => String(item._id)));
  assert.equal((await update({ heroImages: [ref(second)] })).status, 200);

  const { profile } = await (await call('/api/profile')).json();
  assert.equal(profile.heroImages.length, 1);
  assert.equal(profile.heroImages[0].imageUrl, second.imageUrl);
  assert.equal(profile.image.imageUrl, image.imageUrl);
  assert.equal(Object.hasOwn(profile.heroImages[0], 'assetId'), false);
  assert.equal((await update({ heroImages: [] })).status, 200);
  assert.deepEqual((await (await call('/api/profile')).json()).profile.heroImages, []);
});

test('QR settings enforce ownership and purpose, publish display fields, and clear independently', async (t) => {
  const { call, image, collections } = await setup(t);
  const path = '/api/admin/profile';
  const update = (body, actor = 'owner') => call(path, 'PATCH', body, actor);
  const whatsapp = { ...image, _id: new ObjectId(), purpose: 'whatsapp-qr', providerDeleteUrl: 'fixture private value' };
  const wechat = { ...image, _id: new ObjectId(), purpose: 'wechat-qr', width: 91 };
  const foreign = { ...whatsapp, _id: new ObjectId(), ownerId: 'another-owner' };
  const malformed = { ...whatsapp, _id: new ObjectId(), width: 0 };
  collections.mediaAssets.rows.push(whatsapp, wechat, foreign, malformed);
  const qrRef = (record) => ({ assetId: String(record._id) });

  assert.equal((await update({ whatsappQr: qrRef(whatsapp) }, 'visitor')).status, 403);
  assert.equal((await call(path, 'PATCH', { qqNumber: '000123456' })).status, 401);
  for (const [key, value] of [
    ['discord', 'http://discord.example.test'],
    ['discord', 'javascript:alert(1)'],
    ['discord', 'https://user@discord.example.test'],
    ['whatsappPhone', '+example'],
    ['qqNumber', 123456],
    ['qqNumber', '12x456'],
    ['whatsappQr', { assetId: 'bad' }],
    ['whatsappQr', { ...qrRef(whatsapp), imageUrl: 'https://example.test/image.png' }],
    ['whatsappQr', qrRef(wechat)],
    ['whatsappQr', qrRef(foreign)],
    ['whatsappQr', qrRef(malformed)],
    ['wechatQr', qrRef(image)],
  ]) {
    const response = await update({ [key]: value });
    assert.equal(response.status, 422, key);
    assert.ok((await response.json()).fields[key], key);
  }
  assert.equal((await update({ name: 'Existing profile', github: 'https://example.test/owner' })).status, 200);
  const response = await update({
    discord: 'https://discord.example.test/invite',
    qqNumber: '000123456',
    whatsappPhone: ' +1 555 010 1234 ',
    whatsappQr: qrRef(whatsapp),
    wechatQr: qrRef(wechat),
  });
  assert.equal(response.status, 200);
  const { profile: owner } = await response.json();
  assert.equal(owner.whatsappQr.assetId, String(whatsapp._id));
  const read = async () => (await (await call('/api/profile')).json()).profile;
  const profile = await read();
  assert.equal(profile.name, 'Existing profile');
  assert.equal(profile.github, 'https://example.test/owner');
  assert.equal(profile.discord, 'https://discord.example.test/invite');
  assert.equal(profile.qqNumber, '000123456');
  assert.equal(profile.whatsappPhone, '+1 555 010 1234');
  assert.deepEqual(profile.whatsappQr, {
    imageUrl: whatsapp.imageUrl, width: 160, height: 90, altText: 'WhatsApp contact QR code',
  });
  assert.deepEqual(profile.wechatQr, {
    imageUrl: wechat.imageUrl, width: 91, height: 90, altText: 'WeChat contact QR code',
  });
  assert.ok(!JSON.stringify(profile).includes('fixture private value'));

  assert.equal((await update({ whatsappQr: null })).status, 200);
  const cleared = await read();
  assert.equal(cleared.whatsappQr, null);
  assert.deepEqual(cleared.wechatQr, profile.wechatQr);
  assert.equal(cleared.discord, profile.discord);
  assert.equal(cleared.whatsappPhone, profile.whatsappPhone);
  assert.ok(await collections.mediaAssets.findOne({ _id: whatsapp._id }));
  assert.equal((await update({ whatsappPhone: '', qqNumber: '' })).status, 200);
  const numbersCleared = await read();
  assert.equal(numbersCleared.whatsappPhone, '');
  assert.equal(numbersCleared.qqNumber, '');
  assert.deepEqual(numbersCleared.wechatQr, profile.wechatQr);
});
