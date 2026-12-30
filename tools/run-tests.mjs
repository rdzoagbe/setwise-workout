#!/usr/bin/env node
// One-command regression suite runner (dev-only; the shipped app still has
// zero runtime dependencies).
//
//   npm install                      # once: installs Playwright (devDependency)
//   npx playwright install chromium  # once: matching browser build
//   npm test                         # build guides, serve, run suite, tear down
//
// What it does:
//   1. node tools/build-guides.mjs   (skip with SETWISE_SKIP_GUIDE_BUILD=1,
//                                     e.g. in CI where an earlier step built them)
//   2. serves the repo root on http://localhost:8777 (SETWISE_PORT overrides)
//   3. runs tools/verify-browser.mjs with SETWISE_STUB_CATALOG=1 so the RepDB
//      catalog is fulfilled deterministically through Node instead of the
//      browser fetching raw.githubusercontent.com live
//   4. tears the server down and exits with the suite's exit code
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SETWISE_PORT || 8777);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.md': 'text/markdown; charset=utf-8',
};

function run(command, args, env = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, ...env },
    });
    child.on('error', (err) => {
      console.error(`run-tests: failed to start ${command}: ${err.message}`);
      resolvePromise(1);
    });
    child.on('close', (code) => resolvePromise(code ?? 1));
  });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith('/')) pathname += 'index.html';
    const filePath = normalize(join(ROOT, pathname));
    if (filePath !== ROOT && !filePath.startsWith(ROOT + sep)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    const body = await readFile(filePath);
    res.writeHead(200, {
      'content-type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  }
});

let exitCode = 1;
try {
  if (process.env.SETWISE_SKIP_GUIDE_BUILD === '1') {
    console.log('run-tests: skipping guide build (SETWISE_SKIP_GUIDE_BUILD=1)');
  } else {
    exitCode = await run(process.execPath, ['tools/build-guides.mjs']);
    if (exitCode !== 0) {
      console.error('run-tests: guide build failed; not running the suite');
      process.exit(exitCode);
    }
  }

  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(PORT, resolvePromise);
  });
  console.log(`run-tests: serving ${ROOT} at http://localhost:${PORT}`);

  exitCode = await run(process.execPath, ['tools/verify-browser.mjs'], {
    SETWISE_STUB_CATALOG: process.env.SETWISE_STUB_CATALOG ?? '1',
  });
} finally {
  server.close();
}
process.exit(exitCode);
