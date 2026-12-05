import express, { Router } from 'express';
import { toNodeHandler } from 'better-auth/node';
import { handleError, reportError } from './errors.js';
import { createAuth } from './auth.js';
import { ConfigError, loadConfig } from './config.js';
import { createDatabase } from './database.js';
import { requireOwner } from './owner.js';
import { createPostRepository } from './blog/posts.js';
import { ownerPostRoutes, publicPostRoutes } from './blog/routes.js';
import { ownerMediaRoutes } from './media/images.js';
import { reactionRoutes } from './blog/reactions.js';
import { ownerProjectRoutes, publicProjectRoutes } from './projects/routes.js';
import { educationRoutes } from './education.js';
import { documentRoutes } from './documents.js';
import { certificationRoutes } from './certifications/routes.js';
import { profileRoutes, contactRoutes, messageRoutes } from './profile-contact.js';
import { scientificArticleRoutes } from './scientific-articles/routes.js';
import { experienceRoutes } from './experience/routes.js';

export function createApp({ config, database, auth, mediaFetch }) {
  const app = express();
  app.disable('x-powered-by');

  app.all(['/api/auth', '/api/auth/*splat'], (request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  }, toNodeHandler(auth));

  const json = express.json({ limit: '100kb' });
  app.get('/', (_request, response) => response.send('Hello World!'));

  const api = Router();
  const posts = createPostRepository(database.collections?.posts, config.secret);
  api.get('/health', (_request, response) => response.json({ status: 'ok' }));
  api.get('/ready', async (_request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
      await database.ping();
      return response.json({ status: 'ready', database: 'up' });
    } catch {
      return response.status(503).json({ status: 'unavailable', database: 'down' });
    }
  });

  const admin = Router();
  admin.use(requireOwner(auth, config));
  admin.use('/media', ownerMediaRoutes(config, database.collections?.mediaAssets, mediaFetch));
  admin.use(json);
  admin.get('/session', (_request, response) => {
    const { id, email } = response.locals.owner;
    response.json({ owner: { id, email } });
  });
  admin.use('/posts', ownerPostRoutes(posts));
  admin.use('/projects', ownerProjectRoutes(database.collections?.projects, database.collections?.mediaAssets));
  admin.use('/education', educationRoutes(database.collections?.education, {
    owner: true, assets: database.collections?.mediaAssets,
  }));
  admin.use('/certifications', certificationRoutes(database.collections?.certifications, {
    owner: true, assets: database.collections?.mediaAssets,
  }));
  admin.use('/documents', documentRoutes(database.collections?.portfolioSettings, true));
  admin.use('/profile', profileRoutes(database.collections, true));
  admin.use('/messages', messageRoutes(database.collections?.messages));
  admin.use('/experience', experienceRoutes(database.collections?.experience, true));
  admin.use('/scientific-articles', scientificArticleRoutes(database.collections?.scientificArticles, { owner: true, assets: database.collections?.mediaAssets }));
  api.use('/admin', admin);
  api.use('/profile', profileRoutes(database.collections));
  api.use('/posts/:postId/reactions', reactionRoutes(config, database.collections));
  api.use('/contact', contactRoutes(database.collections?.messages, config));
  api.use(json);
  api.use('/posts', publicPostRoutes(posts));
  api.use('/projects', publicProjectRoutes(database.collections?.projects));
  api.use('/experience', experienceRoutes(database.collections?.experience));
  api.use('/scientific-articles', scientificArticleRoutes(database.collections?.scientificArticles));

  api.use('/education', educationRoutes(database.collections?.education));
  api.use('/documents', documentRoutes(database.collections?.portfolioSettings));
  api.use('/certifications', certificationRoutes(database.collections?.certifications));

  app.use('/api', api);
  app.use((_request, response) => response.status(404).json({ error: 'Not found' }));
  app.use(handleError);
  return app;
}

const vercelApp = express();
vercelApp.disable('x-powered-by');

// Reuse the application and MongoClient between requests to a warm function.
let application;
vercelApp.use(async (request, response, next) => {
  let handler;
  try {
    application ??= initializeVercelApp();
    handler = await application;
  } catch (error) {
    if (error instanceof ConfigError) console.error(error.message);
    else reportError('Could not initialize the Vercel API', error);
    return response.set('Cache-Control', 'no-store').status(503).json({
      error: 'API is temporarily unavailable.',
      code: 'API_UNAVAILABLE',
    });
  }
  return handler(request, response, next);
});

async function initializeVercelApp() {
  const config = loadConfig();
  const database = createDatabase(config);
  const auth = createAuth(config, database);
  await auth.$context;
  return createApp({ config, database, auth });
}

export default vercelApp;
