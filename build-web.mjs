// Builds the static frontend into web/ (what Vercel serves). No server code, no source files.
import { cpSync, rmSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
execSync('npx tsc -p tsconfig.json', { stdio: 'inherit' });
rmSync('web', { recursive: true, force: true });
mkdirSync('web');
for (const p of ['index.html', 'css', 'js']) cpSync(p, `web/${p}`, { recursive: true });
console.log('web/ ready');
