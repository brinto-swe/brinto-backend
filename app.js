import express from 'express';
import { createApp } from './src/app.js';
import { createAuth } from './src/auth.js';
import { ConfigError, loadConfig } from './src/config.js';
import { createDatabase } from './src/database.js';
import { reportError } from './src/errors.js';

const app = express();
app.disable('x-powered-by');

// Create one MongoClient per warm function instance. MongoDB connects on demand.
let application;
app.use(async (request, response, next) => {
  let handler;
  try {
    application ??= initialize();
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

async function initialize() {
  const config = loadConfig();
  const database = createDatabase(config);
  const auth = createAuth(config, database);
  await auth.$context;
  return createApp({ config, database, auth });
}

export default app;
