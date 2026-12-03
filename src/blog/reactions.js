import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { Router } from 'express';
import { MongoServerError } from 'mongodb';
import { publicMatch } from './posts.js';
import { BlogError, readId } from './validation.js';

const reactionTypes = ['like', 'love', 'helpful'];
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const windowMs = 60_000;
const timeoutMS = 5_000;

function visitorCookie({ reactionCookieSecret, publicOrigin }) {
  const secure = publicOrigin.startsWith('https:');
  const name = secure ? '__Host-brinto-reaction-visitor' : 'brinto-reaction-visitor';
  const hash = (purpose, token) => createHmac('sha256', reactionCookieSecret)
    .update(`brinto:reactions:${purpose}:v1:`).update(token).digest('base64url');
  const identity = (token) => hash('visitor', token);

  return {
    read(request) {
      const matches = (request.get('Cookie') ?? '').split(';').map((cookie) => cookie.trim())
        .filter((cookie) => cookie.startsWith(name + '='));
      if (matches.length !== 1) return null;
      const [token, signature, extra] = matches[0].slice(name.length + 1).split('.');
      if (extra !== undefined || !tokenPattern.test(token) || !tokenPattern.test(signature ?? '')) return null;
      const expected = hash('cookie', token);
      return timingSafeEqual(Buffer.from(signature), Buffer.from(expected)) ? identity(token) : null;
    },
    issue(response) {
      const token = randomBytes(32).toString('base64url');
      response.cookie(name, `${token}.${hash('cookie', token)}`, {
        httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: 180 * 24 * 60 * 60 * 1000,
      });
      return identity(token);
    },
  };
}

// The same-origin rewrite provides no trusted per-client address.
function reactionLimits() {
  let resetAt = 0;
  let reads = 0;
  let mutations = 0;
  const visitors = new Map();
  return (response, mutating, visitorId) => {
    const now = Date.now();
    if (now >= resetAt) {
      resetAt = now + windowMs;
      reads = mutations = 0;
      visitors.clear();
    }
    const visitorWrites = visitors.get(visitorId) ?? 0;
    if (mutating ? mutations >= 240 || visitorWrites >= 20 : reads >= 600) {
      response.set('Retry-After', String(Math.ceil((resetAt - now) / 1000)));
      throw new BlogError(429, 'REACTION_RATE_LIMIT', 'Too many reaction requests. Try again shortly.');
    }
    if (mutating) {
      mutations++;
      if (visitorId) visitors.set(visitorId, visitorWrites + 1);
    } else reads++;
  };
}

async function summarize(collection, postId, visitorId) {
  const groups = await collection.aggregate([
    { $match: { postId, type: { $in: reactionTypes } } },
    { $group: {
      _id: '$type', count: { $sum: 1 },
      own: { $max: { $cond: [{ $eq: ['$visitorId', visitorId] }, 1, 0] } },
    } },
  ], { timeoutMS }).toArray();
  const counts = { like: 0, love: 0, helpful: 0 };
  let currentReaction = null;
  for (const { _id, count, own } of groups) {
    counts[_id] = count;
    if (own) currentReaction = _id;
  }
  return { counts, total: counts.like + counts.love + counts.helpful, currentReaction };
}

async function setReaction(collection, filter, type) {
  const now = new Date();
  for (let attempt = 0; ; attempt++) {
    try {
      await collection.updateOne(filter, {
        $set: { type, updatedAt: now },
        $setOnInsert: { createdAt: now },
      }, { upsert: true, timeoutMS });
      return;
    } catch (error) {
      if (attempt === 2 || !(error instanceof MongoServerError) || error.code !== 11000 ||
          error.keyPattern?.postId !== 1 || error.keyPattern?.visitorId !== 1) throw error;
      // A competing upsert won the unique key. Retrying updates that same row.
    }
  }
}

export function reactionRoutes(config, { posts, reactions } = {}) {
  const router = Router({ mergeParams: true });
  const cookie = config.reactionCookieSecret ? visitorCookie(config) : null;
  const limit = reactionLimits();
  const parse = express.json({ limit: '2kb' });

  async function prepare(request, response, next) {
    response.set('Cache-Control', 'no-store');
    response.vary('Cookie');
    const mutating = request.method === 'PUT' || request.method === 'DELETE';
    if (mutating && request.get('Origin') !== config.publicOrigin) {
      throw new BlogError(403, 'UNTRUSTED_ORIGIN', 'Untrusted origin');
    }
    if (!cookie) throw new BlogError(503, 'REACTIONS_UNAVAILABLE', 'Reactions are temporarily unavailable.');
    const visitorId = cookie.read(request);
    limit(response, mutating, visitorId);
    const postId = readId(request.params.postId);
    const post = await posts.findOne({ _id: postId, ...publicMatch(new Date()) }, { projection: { _id: 1 }, timeoutMS });
    if (!post) throw new BlogError(404, 'POST_NOT_FOUND', 'Post not found');
    if (mutating && !visitorId) {
      throw new BlogError(428, 'REACTION_COOKIE_REQUIRED', 'Load reactions before submitting.');
    }
    Object.assign(response.locals, { postId, visitorId: visitorId ?? cookie.issue(response) });
    return next();
  }

  async function result(_request, response) {
    const { postId, visitorId } = response.locals;
    return response.json(await summarize(reactions, postId, visitorId));
  }
  router.get('/', prepare, result);
  router.put('/', prepare, parse, async (request, response) => {
    const { body } = request;
    if (!body || Object.keys(body).length !== 1 || !reactionTypes.includes(body.type)) {
      throw new BlogError(422, 'INVALID_REACTION', 'Choose Like, Love, or Helpful.');
    }
    const { postId, visitorId } = response.locals;
    await setReaction(reactions, { postId, visitorId }, body.type);
    return result(request, response);
  });
  router.delete('/', prepare, async (request, response) => {
    const { postId, visitorId } = response.locals;
    await reactions.deleteOne({ postId, visitorId }, { timeoutMS });
    return response.json(await summarize(reactions, postId, null));
  });
  return router;
}
