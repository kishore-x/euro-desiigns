import { serve } from '@hono/node-server';
import { resolve } from 'node:path';
import { connect } from './db/client.js';
import { createApp } from './app.js';
import { seed } from './seed.js';

const need = (k: string) => { const v = process.env[k]; if (!v) { console.error(`Missing env ${k}`); process.exit(1); } return v; };
const { db, close } = await connect(need('DATABASE_URL'));
const secret = need('JWT_SECRET');
if (secret.length < 32) { console.error('JWT_SECRET must be at least 32 characters'); process.exit(1); }
await seed(db, { password: need('SEED_PASSWORD'), demoData: process.env.SEED_DEMO_DATA !== 'false' });

const app = createApp({ db, jwtSecret: secret, demoPassword: process.env.DEMO_PASSWORD, quickLogin: process.env.BETA_QUICK_LOGIN === 'true' ? ['purchase', 'store', 'site'] : [], staticDir: process.env.STATIC_DIR ? resolve(process.env.STATIC_DIR) : undefined, secureCookies: process.env.SECURE_COOKIES === 'true' });
const server = serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000), hostname: '0.0.0.0' }, i => console.log(`listening on :${i.port}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(async () => { await close(); process.exit(0); }));
