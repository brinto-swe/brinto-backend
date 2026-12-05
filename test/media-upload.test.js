import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import sharp from 'sharp';
import { createApp } from '../src/app.js';

const publicOrigin = 'http://localhost:3000';
const ownerEmail = 'owner@example.test';
const endpoint = '/api/admin/media/images';
const mockKey = 'fixture-imgbb-key';
const privateDeletionUrl = 'https://ibb.co/fixture/private-delete-token';
const imageUrl = 'https://i.ibb.co/fixture/test.png';
const pixels = (width = 6, height = 4) => sharp({
  create: { width, height, channels: 3, background: '#234597' },
});
const png = await pixels().png().toBuffer();

async function fixture(t, { config, provider, insert } = {}) {
  const documents = [];
  const calls = [];
  const auth = {
    api: { async getSession({ headers }) {
      const identity = headers.get('cookie')?.split('=')[1];
      if (!identity) return null;
      return {
        user: { id: 'fixture-owner-id', email: identity === 'guest' ? 'guest@example.test' : ownerEmail,
          emailVerified: identity !== 'unverified' },
        session: { expiresAt: new Date(Date.now() + (identity === 'expired' ? -1000 : 60_000)) },
      };
    } },
  };
  const database = { collections: { mediaAssets: {
    insertOne: insert ?? (async (document) => documents.push(document)),
  } } };
  const mediaFetch = async (url, options) => {
    calls.push({ url, options });
    if (provider) return provider(url, options);
    return Response.json({ success: true, data: { id: 'fixture', url: imageUrl, delete_url: privateDeletionUrl } });
  };
  const server = createApp({
    auth, database, mediaFetch,
    config: { publicOrigin, ownerEmail, imgBBKey: mockKey, imageUploadMaxBytes: 1024, ...config },
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (body, { identity = 'owner', origin = publicOrigin, headers = {} } = {}) => fetch(base + endpoint, {
    method: 'POST', body, headers: { Origin: origin, ...(identity ? { Cookie: `fixture=${identity}` } : {}), ...headers },
  });
  return { base, request, calls, documents };
}

function form(bytes = png, mimeType = 'image/png', purpose = 'profile') {
  const data = new FormData();
  data.set('image', new Blob([bytes], { type: mimeType }), 'claim.png');
  data.set('purpose', purpose);
  return data;
}

test('existing owner and origin checks run before media configuration or parsing', async (t) => {
  const { request, calls } = await fixture(t, { config: { imgBBKey: undefined } });
  for (const [identity, status] of [[null, 401], ['guest', 403], ['unverified', 403], ['expired', 401]]) {
    assert.equal((await request('not multipart', { identity })).status, status);
  }
  assert.equal((await request(form(), { origin: 'https://wrong.example' })).status, 403);
  const unavailable = await request(form());
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).code, 'UPLOAD_UNAVAILABLE');
  assert.equal(calls.length, 0);
});

test('accepts decoded PNG, JPEG and WebP and stores only validated metadata', async (t) => {
  const { request, calls, documents } = await fixture(t);
  for (const [format, mime] of [['png', 'image/png'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp']]) {
    const bytes = await pixels().toFormat(format).toBuffer();
    const response = await request(form(bytes, mime, 'blog-cover'));
    assert.equal(response.status, 201);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    const { url, options } = calls.at(-1);
    const sent = options.body.get('image');
    assert.equal(url.origin + url.pathname, 'https://api.imgbb.com/1/upload');
    assert.equal(url.searchParams.get('key'), mockKey);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(sent.type, mime);
    assert.notEqual(sent.name, 'claim.png');
    const metadata = await sharp(Buffer.from(await sent.arrayBuffer())).metadata();
    assert.equal(metadata.format, format);
    assert.equal(metadata.exif, undefined);
    const saved = documents.at(-1);
    assert.ok(saved._id instanceof ObjectId);
    assert.ok(saved.createdAt instanceof Date);
    assert.deepEqual(saved, {
      _id: saved._id, providerImageId: 'fixture', imageUrl, width: 6, height: 4,
      mimeType: mime, fileSize: sent.size, purpose: 'blog-cover', ownerId: 'fixture-owner-id',
      createdAt: saved.createdAt, attachmentState: 'unattached',
    });
    assert.deepEqual(body, {
      assetId: saved._id.toHexString(), imageUrl, width: 6, height: 4, mimeType: mime, fileSize: sent.size,
    });
    assert.ok(!JSON.stringify(body).includes(privateDeletionUrl));
  }
});

test('rejects invalid multipart, duplicate fields, remote URL and invalid purpose', async (t) => {
  const { request, calls } = await fixture(t);
  assert.equal((await request('https://example.test/image.png')).status, 415);
  const duplicate = form();
  duplicate.append('image', new Blob([png], { type: 'image/png' }), 'second.png');
  const remote = form();
  remote.set('image', 'https://example.test/image.png');
  for (const invalid of [duplicate, remote, form(png, 'image/png', 'anything')]) {
    assert.equal((await request(invalid)).status, 400);
  }
  assert.equal((await request('broken body', { headers: { 'Content-Type': 'multipart/form-data' } })).status, 400);
  assert.equal(calls.length, 0);
});

test('rejects unsupported, spoofed, malformed and oversized images before calling ImgBB', async (t) => {
  const { request, calls } = await fixture(t);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>';
  const testCases = [
    [form(svg, 'image/svg+xml'), 415],
    [form(svg), 422],
    [form(Buffer.from([0x4d, 0x5a])), 422],
    [form(png, 'image/jpeg'), 422],
    [form(png.subarray(0, 43)), 422],
    [form(await pixels(6001, 1).png().toBuffer()), 422],
    [form(Buffer.alloc(1025)), 413],
    [form(Buffer.alloc(18 * 1024)), 413],
  ];
  for (const [input, expected] of testCases) {
    assert.equal((await request(input)).status, expected);
  }
  assert.equal(calls.length, 0);
});

test('a slow request body returns a sanitized 408', async (t) => {
  const { base, calls } = await fixture(t, { config: { imageBodyTimeoutMs: 30 } });
  const response = await new Promise((resolve, reject) => {
    const input = http.request(base + endpoint, {
      method: 'POST',
      headers: { Cookie: 'fixture=owner', Origin: publicOrigin, 'Content-Type': 'multipart/form-data; boundary=test',
        'Content-Length': '90' },
    }, resolve);
    input.on('error', reject);
    input.write('--test\r\n');
  });
  assert.equal(response.statusCode, 408);
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  assert.equal(JSON.parse(Buffer.concat(chunks)).code, 'UPLOAD_TIMEOUT');
  assert.equal(calls.length, 0);
});

test('maps provider timeout to 504 without persisting anything', async (t) => {
  const { request, documents } = await fixture(t, {
    config: { imageProviderTimeoutMs: 30 },
    provider: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  });
  const timedOut = await request(form());
  assert.equal(timedOut.status, 504);
  assert.equal((await timedOut.json()).code, 'IMAGE_PROVIDER_TIMEOUT');
  assert.equal(documents.length, 0);
});

test('sanitizes provider failure, network exceptions and invalid provider URLs', async (t) => {
  const { request, documents } = await fixture(t, {
    provider: (url) => {
      throw new Error(`${url.href} ${privateDeletionUrl}`);
    },
  });
  const response = await request(form());
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'The image host could not complete the upload.', code: 'IMAGE_PROVIDER_FAILED' });
  assert.equal(documents.length, 0);
  const invalid = [
    () => Response.json({ error: mockKey, delete_url: privateDeletionUrl }, { status: 429 }),
    () => Response.json({ success: true, data: { id: 'fixture', url: privateDeletionUrl } }),
    () => Response.json({ success: true, data: { id: 'fixture', url: imageUrl + '?secret=' + mockKey } }),
    () => new Response('x'.repeat(17 * 1024)),
  ];
  for (const provider of invalid) {
    const instance = await fixture(t, { provider });
    const bad = await instance.request(form());
    assert.equal(bad.status, 502);
    const body = await bad.text();
    assert.ok(!body.includes(mockKey) && !body.includes(privateDeletionUrl));
    assert.equal(instance.documents.length, 0);
  }
});

test('a failed asset insert cannot return success or expose provider data', async (t) => {
  const { request, calls } = await fixture(t, {
    insert: async () => { throw new Error(privateDeletionUrl); },
  });
  const response = await request(form());
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Internal server error' });
  assert.equal(calls.length, 1);
});

test('education logo upload preserves transparent PNG and WebP pixels and metadata', async (t) => {
  const { request, calls, documents } = await fixture(t);
  for (const format of ['png', 'webp']) {
    const bytes = await sharp({
      create: { width: 6, height: 4, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    }).toFormat(format).toBuffer();
    const mime = `image/${format}`;
    const response = await request(form(bytes, mime, 'education-logo'));
    assert.equal(response.status, 201);
    const sent = calls.at(-1).options.body.get('image');
    const decoded = sharp(Buffer.from(await sent.arrayBuffer()));
    assert.equal((await decoded.metadata()).hasAlpha, true);
    assert.ok((await decoded.extractChannel('alpha').raw().toBuffer()).every((byte) => byte === 0));
    const body = await response.json();
    const saved = documents.at(-1);
    assert.equal(body.assetId, saved._id.toHexString());
    assert.equal(saved.purpose, 'education-logo');
    assert.equal(saved.attachmentState, 'unattached');
    assert.deepEqual([body.width, body.height, body.mimeType, body.fileSize], [6, 4, mime, sent.size]);
  }
});

test('QR purpose uploads preserve the full PNG frame and keep provider metadata private', async (t) => {
  const { request, calls, documents } = await fixture(t);
  for (const purpose of ['whatsapp-qr', 'wechat-qr']) {
    const response = await request(form(png, 'image/png', purpose));
    assert.equal(response.status, 201);
    assert.equal(documents.at(-1).purpose, purpose);
    const uploaded = calls.at(-1).options.body.get('image');
    const processed = await sharp(Buffer.from(await uploaded.arrayBuffer())).raw().toBuffer();
    assert.deepEqual(processed, await sharp(png).raw().toBuffer());
    const body = await response.json();
    assert.equal(body.width, 6);
    assert.equal(body.height, 4);
    assert.equal(Object.hasOwn(body, 'providerImageId'), false);
    assert.ok(!JSON.stringify(body).includes(privateDeletionUrl));
  }
});

test('provider timing records correlate concurrent QR requests and redact diagnostic payloads', async (t) => {
  const lines = [];
  t.mock.method(console, 'info', (line) => lines.push(line));
  const { request } = await fixture(t, {
    provider: async (url) => {
      const request = { origin: url.origin, method: 'POST', path: url.pathname + url.search };
      const unrelated = { origin: 'https://example.test', method: 'POST', path: request.path };
      channel('undici:request:create').publish({ request: unrelated });
      channel('undici:client:sendHeaders').publish({ request: unrelated });
      channel('undici:request:create').publish({ request });
      channel('undici:client:sendHeaders').publish({
        request, socket: { encrypted: true, remoteAddress: 'private-socket-address' },
        headers: 'Authorization: private-header',
      });
      await Promise.resolve();
      channel('undici:request:bodySent').publish({ request, chunk: 'private-image-bytes' });
      return Response.json({ success: true, data: { id: 'fixture', url: imageUrl, delete_url: privateDeletionUrl } },
        { headers: { 'Set-Cookie': 'private-cookie' } });
    },
  });
  const purposes = ['whatsapp-qr', 'wechat-qr'];
  const responses = await Promise.all(purposes.map((purpose) => request(form(png, 'image/png', purpose))));
  const events = lines.map(JSON.parse);
  const ids = new Set(events.map(({ requestId }) => requestId));
  assert.equal(ids.size, 2);
  for (const [index, purpose] of purposes.entries()) {
    const trace = events.filter((event) => event.purpose === purpose);
    assert.deepEqual(trace.map(({ stage }) => stage),
      ['request_start', 'connection_ready', 'request_body_sent', 'response_headers', 'response_body_completed', 'finished']);
    assert.equal(new Set(trace.map(({ requestId }) => requestId)).size, 1);
    assert.ok(trace.every((event, i) => event.elapsedMs >= (trace[i - 1]?.elapsedMs ?? 0)));
    assert.equal(trace[1].tls, true);
    assert.equal(trace[3].status, 200);
    assert.equal(trace.at(-1).outcome, 'success');
    assert.equal(responses[index].status, 201);
    const response = await responses[index].json();
    assert.ok(!Object.hasOwn(response, 'requestId'));
  }
  for (const secret of [mockKey, privateDeletionUrl, imageUrl, 'private-header', 'private-cookie', 'private-image-bytes', 'private-socket-address']) {
    assert.ok(!lines.join('\n').includes(secret));
  }
});

test('timeout timing distinguishes waiting for headers from reading the response body', async (t) => {
  const events = [];
  t.mock.method(console, 'info', (line) => events.push(JSON.parse(line)));
  for (const headers of [false, true]) {
    const { request, documents, calls } = await fixture(t, {
      config: { imageProviderTimeoutMs: 30 },
      provider: (_url, { signal }) => {
        const onAbort = (callback) => signal.addEventListener('abort', () => callback(signal.reason), { once: true });
        if (!headers) return new Promise((_resolve, reject) => onAbort(reject));
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"success":'));
            onAbort((error) => controller.error(error));
          },
        }));
      },
    });
    const response = await request(form(png, 'image/png', 'wechat-qr'));
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), { error: 'The image host timed out.', code: 'IMAGE_PROVIDER_TIMEOUT' });
    const finish = events.at(-1);
    assert.equal(finish.outcome, 'timeout');
    assert.equal(finish.phase, headers ? 'response_body' : 'exchange');
    assert.equal(finish.responseHeadersObserved, headers);
    assert.equal(finish.responseBodyCompleted, false);
    assert.equal(finish.requestBodySentObserved, false);
    assert.equal(documents.length, 0);
    assert.equal(calls.length, 1);
  }
});

test('network exceptions expose only allowlisted stage categories to server logs', async (t) => {
  const events = [];
  t.mock.method(console, 'info', (line) => events.push(JSON.parse(line)));
  const { request } = await fixture(t, {
    provider: (url) => {
      throw new TypeError(url.href, { cause: Object.assign(new Error(privateDeletionUrl), { code: 'EAI_AGAIN' }) });
    },
  });
  const response = await request(form());
  assert.equal(response.status, 502);
  assert.equal(events.at(-1).outcome, 'request_error');
  assert.equal(events.at(-1).networkStage, 'dns');
  assert.ok(!JSON.stringify(events).includes(mockKey));
  assert.ok(!JSON.stringify(events).includes(privateDeletionUrl));
});

test('each Admin image purpose uses the shared pipeline and preserves its association', async (t) => {
  const purposes = ['profile', 'hero-banner', 'project', 'education-logo', 'certification-thumbnail',
    'blog-cover', 'blog-content', 'whatsapp-qr', 'wechat-qr', 'scientific-article-cover'];
  const { request, documents } = await fixture(t);
  for (const purpose of purposes) {
    const response = await request(form(png, 'image/png', purpose));
    assert.equal(response.status, 201, purpose);
    assert.equal(documents.at(-1).purpose, purpose);
    assert.equal(documents.at(-1).attachmentState, 'unattached');
    assert.equal((await response.json()).assetId, String(documents.at(-1)._id));
  }
  assert.equal(documents.length, purposes.length);
});

test('provider credentials rejection has an actionable error without provider details', async (t) => {
  const { request, documents, calls } = await fixture(t, {
    provider: () => Response.json({ error: mockKey, delete_url: privateDeletionUrl }, { status: 403 }),
  });
  const response = await request(form(png, 'image/png', 'scientific-article-cover'));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    code: 'IMAGE_PROVIDER_AUTH', error: 'The image host rejected the server credentials.',
  });
  assert.equal(documents.length, 0);
  assert.equal(calls.length, 1);
});

test('a near-limit project JPEG can be compressed after normalization expands it', async (t) => {
  const width = 3380;
  const height = 2900;
  const raw = Buffer.alloc(width * height * 3);
  let state = 0x12345678;
  for (let i = 0; i < raw.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    raw[i] = state & 255;
  }
  const maxBytes = 5 * 1024 * 1024;
  const original = await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 63 }).toBuffer();
  assert.ok(original.length >= 4_400_000 && original.length < maxBytes, original.length);
  const expanded = await sharp(original).autoOrient().jpeg().toBuffer();
  assert.ok(expanded.length > maxBytes, expanded.length);
  const { request, calls, documents } = await fixture(t, { config: { imageUploadMaxBytes: maxBytes } });
  const response = await request(form(original, 'image/jpeg', 'project'));
  assert.equal(response.status, 201);
  const result = await response.json();
  const sent = calls[0].options.body.get('image');
  assert.equal(sent.type, 'image/jpeg');
  assert.ok(sent.size <= maxBytes);
  assert.equal(result.fileSize, sent.size);
  assert.equal(documents[0].mimeType, sent.type);
  assert.deepEqual([result.width, result.height], [width, height]);

  const certificate = await request(form(original, 'image/jpeg', 'certification-thumbnail'));
  assert.equal(certificate.status, 201);
  const preview = await certificate.json();
  assert.equal(preview.mimeType, 'image/webp');
  assert.equal(preview.width, 1800);
  assert.ok(preview.fileSize < original.length / 2, String(preview.fileSize));
});

test('a QR image that grows during normalization falls back to pixel-identical WebP', async (t) => {
  const width = 192;
  const height = 160;
  const raw = Buffer.alloc(width * height * 3);
  let state = 1234567;
  for (let i = 0; i < raw.length; i += 3) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const value = state >>> 24;
    raw[i] = value;
    raw[i + 1] = value * 73 & 255;
    raw[i + 2] = value * 137 & 255;
  }
  const original = await sharp(raw, { raw: { width, height, channels: 3 } }).png({ palette: true, colours: 256, dither: 0 }).toBuffer();
  const maxBytes = 40_000;
  assert.ok(original.length < maxBytes);
  assert.ok((await sharp(original).png().toBuffer()).length > maxBytes);
  const { request, calls, documents } = await fixture(t, { config: { imageUploadMaxBytes: maxBytes } });
  const response = await request(form(original, 'image/png', 'whatsapp-qr'));
  assert.equal(response.status, 201);
  const result = await response.json();
  const sent = calls[0].options.body.get('image');
  assert.equal(sent.type, 'image/webp');
  assert.equal(result.mimeType, sent.type);
  assert.equal(documents[0].fileSize, sent.size);
  assert.deepEqual(await sharp(Buffer.from(await sent.arrayBuffer())).raw().toBuffer(), await sharp(original).raw().toBuffer());
});

test('large certificate images reach the provider as bounded WebP previews', async (t) => {
  const width = 3200;
  const height = 2400;
  const original = await pixels(width, height).png().toBuffer();
  const { request, calls, documents } = await fixture(t, { config: { imageUploadMaxBytes: 5 * 1024 * 1024 } });
  const response = await request(form(original, 'image/png', 'certification-thumbnail'));
  assert.equal(response.status, 201);
  const body = await response.json();
  const uploaded = calls[0].options.body.get('image');
  const metadata = await sharp(Buffer.from(await uploaded.arrayBuffer())).metadata();
  assert.equal(uploaded.type, 'image/webp');
  assert.ok(uploaded.name.endsWith('.webp'));
  assert.equal(metadata.format, 'webp');
  assert.deepEqual([metadata.width, metadata.height], [2200, 1650]);
  assert.deepEqual([body.width, body.height, body.mimeType, body.fileSize], [2200, 1650, 'image/webp', uploaded.size]);
  assert.equal(documents[0].purpose, 'certification-thumbnail');
  assert.equal(documents[0].mimeType, body.mimeType);
});
