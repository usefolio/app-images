// The profile, the snapshot and the gate of an image (stages 2 and 3 of the fast-open design of Folio). The image runs in
// unkernel in real browsers (Playwright), on a page with no cross-origin isolation (as the File Browser), with no network.
//
//   node tools/snapshot.mjs <app> <image.erofs> --out <folder> [--engines chromium,firefox,webkit] [--profile 5]
//   node tools/snapshot.mjs --check-record <app> <snapshot record .json>
//
// 1. The profile, in Chromium: `--profile` cold starts; `startMs` is their median (from the start command to the first
//    answer of the check's path).
// 2. The snapshot, only when `startMs` is above `snapshot.thresholdMs` of app.json (decision D1 of the design): the guest
//    of one more cold start, after the app's smoke steps, with no file cache (`drop_caches`). It goes to the out folder as
//    `<app>-<sha16>-<unkernel version>.snapshot` (gzip of unkernel's encodeSnapshot), with its record
//    `<app>-<sha16>-<unkernel version>.snapshot.json`.
// 3. The gate, in each engine: a cold start within `budget.startMs` and `budget.memoryMiB`, the smoke steps; with a
//    snapshot, a restore that answers within 10 s and the smoke steps again. A failure ends the run with 1, and the out
//    folder then has no file.
//
// --check-record: the record of a snapshot names the guest and the server of app.json (the runner restores a snapshot
// only for the same start). A difference fails.
//
// The engines come from `playwright` of tools/package.json. PLAYWRIGHT_<ENGINE>_PATH names another program of an engine.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 ? argv[at + 1] : fallback;
};
const unkernelVersion = JSON.parse(readFileSync(join(here, 'node_modules/unkernel/package.json'), 'utf8')).version;
const specOf = (app) => JSON.parse(readFileSync(resolve(here, '..', 'apps', app, 'app.json'), 'utf8'));
/** What a snapshot was made with: the runner restores it only when its launch has the same. */
const madeWith = (spec) => ({ guest: spec.guest, server: spec.server, project: '/project', mounts: ['/workspace', '/project'] });
const canonical = (value) => JSON.stringify(value, (_, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));

if (argv[0] === '--check-record') {
  const [, app, file] = argv;
  const record = JSON.parse(readFileSync(file, 'utf8'));
  const want = canonical(madeWith(specOf(app)));
  const have = canonical(record.made);
  if (want !== have) {
    console.error(`FAIL the snapshot record ${file} was made with another start than app.json:\n  record:   ${have}\n  app.json: ${want}`);
    process.exit(1);
  }
  if (record.unkernel !== unkernelVersion) {
    console.error(`FAIL the snapshot record is of unkernel ${record.unkernel}, the tools have ${unkernelVersion}`);
    process.exit(1);
  }
  console.log(`PASS the snapshot record names the start of app.json and unkernel ${unkernelVersion}`);
  process.exit(0);
}

const [app, imagePath] = argv;
const outDir = option('out');
if (!app || !imagePath || !outDir) {
  console.error('usage: snapshot.mjs <app> <image.erofs> --out <folder> [--engines chromium,firefox,webkit] [--profile 5]');
  process.exit(2);
}
const engines = option('engines', 'chromium,firefox,webkit').split(',').filter(Boolean);
const profileRuns = Number(option('profile', '5'));
const spec = specOf(app);
const { guest, server, check } = spec;
const budget = spec.budget ?? {};
const thresholdMs = spec.snapshot?.thresholdMs ?? 8000;
const smokeSteps = spec.smoke ?? [{ path: check.path, status: check.status }];

const imageBytes = statSync(imagePath).size;
const imageSha = createHash('sha256').update(readFileSync(imagePath)).digest('hex');
const name = `${app}-${imageSha.slice(0, 16)}-${unkernelVersion}`;
mkdirSync(outDir, { recursive: true });
const snapshotFile = join(outDir, `${name}.snapshot`);
const partFile = `${snapshotFile}.part`;

const workerJs = (
  await build({ entryPoints: [join(here, 'browser/worker.mjs')], bundle: true, format: 'esm', platform: 'browser', write: false, logLevel: 'error', conditions: ['browser'] })
).outputFiles[0].text;
const page = `<!doctype html><meta charset="utf-8"><title>factory</title><script type="module">
const worker = new Worker('/worker.js', { type: 'module' });
let next = 0; const waiting = new Map();
worker.onmessage = (e) => { const w = waiting.get(e.data.id); waiting.delete(e.data.id); e.data.ok ? w.resolve(e.data.value) : w.reject(new Error(e.data.error + '\\nlog: ' + (e.data.logs || []).join(' | '))); };
worker.onerror = (e) => { for (const w of waiting.values()) w.reject(new Error('worker: ' + e.message)); waiting.clear(); };
window.rpc = (method, args) => new Promise((resolve, reject) => { const id = next++; waiting.set(id, { resolve, reject }); worker.postMessage({ id, method, args }); });
window.ready = true;
</script>`;

// The server of the page, the Worker, the image (with ranges) and the snapshot file. No isolation headers: the File
// Browser has none, and the memory of a guest of such a page is the memory that a restore there needs.
const http = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/upload') {
    rmSync(partFile, { force: true });
    const out = createWriteStream(partFile);
    req.pipe(out);
    out.on('finish', () => res.writeHead(204).end());
    out.on('error', () => res.writeHead(500).end());
    return;
  }
  if (url.pathname === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
  if (url.pathname === '/worker.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(workerJs);
  // The files of unkernel that its code loads next to the bundle (the kernel, and the modules of its devices).
  const own = /^\/([\w.-]+\.(wasm|mjs))$/.exec(url.pathname);
  if (own && existsSync(join(here, 'node_modules/unkernel/dist', own[1]))) {
    return res.writeHead(200, { 'Content-Type': own[2] === 'wasm' ? 'application/wasm' : 'text/javascript' }).end(readFileSync(join(here, 'node_modules/unkernel/dist', own[1])));
  }
  const file = url.pathname === '/image.erofs' ? imagePath : url.pathname === '/snapshot' ? snapshotFile : null;
  if (!file || !existsSync(file)) return res.writeHead(404).end();
  const size = statSync(file).size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  if (range) {
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return void createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': size });
  createReadStream(file).pipe(res);
});
await new Promise((done) => http.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${http.address().port}`;
const image = { url: `${origin}/image.erofs`, sha256: imageSha, size: imageBytes };

const playwright = await import('playwright');
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const report = { app, image: { sha256: imageSha, size: imageBytes }, unkernel: unkernelVersion, thresholdMs, engines: {} };
const failures = [];
const fail = (engine, what) => {
  failures.push(`${engine}: ${what}`);
  console.log(`FAIL ${engine}: ${what}`);
};

async function withEngine(engine, run) {
  const executablePath = process.env[`PLAYWRIGHT_${engine.toUpperCase()}_PATH`] || undefined;
  const browser = await playwright[engine].launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const tab = await (await browser.newContext()).newPage();
    await tab.goto(origin);
    await tab.waitForFunction(() => window.ready === true);
    const rpc = (method, args) => tab.evaluate(([m, a]) => window.rpc(m, a), [method, args ?? {}]);
    return await run(rpc);
  } finally {
    await browser.close();
  }
}
const args = { image, guest, server, check };

let files = null;
let snapshot = null;
try {
  // 1 and 2. The profile and the snapshot, in Chromium.
  await withEngine('chromium', async (rpc) => {
    const starts = [];
    for (let i = 0; i < profileRuns; i++) {
      const cold = await rpc('cold', args);
      starts.push(cold);
      console.log(`  profile ${i + 1}/${profileRuns}: startMs ${cold.startMs}, guest ${cold.guestUsedMiB} MiB, image read ${cold.imageBytesRead}`);
      if (i < profileRuns - 1) await rpc('stop');
    }
    const last = starts[starts.length - 1];
    report.profile = {
      engine: 'chromium',
      runs: starts.length,
      startMs: median(starts.map((s) => s.startMs)),
      startsMs: starts.map((s) => s.startMs),
      guestUsedMiB: median(starts.map((s) => s.guestUsedMiB ?? 0)),
      imageBytesRead: last.imageBytesRead,
      account: last.account,
      links: last.links,
    };
    if (last.account !== 'user') fail('chromium', `the server runs as ${last.account}, not as user`);
    if (last.links !== 'lo') fail('chromium', `the guest has a network device: ${last.links}`);
    files = await rpc('projectFiles');
    if (report.profile.startMs > thresholdMs) {
      const smoke = await rpc('smoke', { server, smoke: smokeSteps });
      if (!smoke.every((s) => s.ok)) fail('chromium', `smoke before the snapshot: ${JSON.stringify(smoke)}`);
      snapshot = await rpc('snapshot', { uploadUrl: `${origin}/upload` });
      renameSync(partFile, snapshotFile);
      snapshot.sha256 = createHash('sha256').update(readFileSync(snapshotFile)).digest('hex');
      console.log(`  snapshot: ${(snapshot.bytes / 1048576).toFixed(1)} MiB (gzip; ${(snapshot.encodedBytes / 1048576).toFixed(0)} MiB encoded), fingerprint ${snapshot.fingerprint}`);
      if (budget.snapshotMiB && snapshot.bytes > budget.snapshotMiB * 1048576) fail('chromium', `the snapshot is ${(snapshot.bytes / 1048576).toFixed(1)} MiB, the budget ${budget.snapshotMiB} MiB`);
    } else {
      console.log(`  startMs ${report.profile.startMs} ≤ ${thresholdMs}: no snapshot`);
    }
    await rpc('stop');
  });

  // 3. The gate, in each engine.
  for (const engine of engines) {
    const result = await withEngine(engine, async (rpc) => {
      const out = {};
      const cold = await rpc('cold', args);
      out.cold = { startMs: cold.startMs, guestUsedMiB: cold.guestUsedMiB, bootMs: cold.bootMs };
      if (budget.startMs && cold.startMs > budget.startMs) fail(engine, `cold start ${cold.startMs} ms, the budget ${budget.startMs} ms`);
      if (budget.memoryMiB && cold.guestUsedMiB > budget.memoryMiB) fail(engine, `the guest uses ${cold.guestUsedMiB} MiB, the budget ${budget.memoryMiB} MiB`);
      const smoke = await rpc('smoke', { server, smoke: smokeSteps });
      if (!smoke.every((s) => s.ok)) fail(engine, `smoke of the cold start: ${JSON.stringify(smoke)}`);
      await rpc('stop');
      if (snapshot) {
        const restored = await rpc('restore', { ...args, files, snapshotUrl: `${origin}/snapshot` });
        out.restore = restored;
        if (!restored.answerMs) fail(engine, 'the restore did not answer in 10 s');
        else {
          const again = await rpc('smoke', { server, smoke: smokeSteps });
          if (!again.every((s) => s.ok)) fail(engine, `smoke of the restore: ${JSON.stringify(again)}`);
        }
        await rpc('stop');
      }
      return out;
    }).catch((error) => {
      fail(engine, String(error?.message ?? error).slice(0, 1500));
      return null;
    });
    report.engines[engine] = result;
    console.log(`  ${engine}: ${JSON.stringify(result)}`);
  }
} catch (error) {
  fail('run', String(error?.message ?? error).slice(0, 2000));
} finally {
  http.close();
}

if (failures.length > 0) {
  rmSync(snapshotFile, { force: true });
  rmSync(partFile, { force: true });
  console.log(JSON.stringify(report));
  process.exit(1);
}
if (snapshot) {
  const record = {
    app,
    image: { sha256: imageSha, size: imageBytes },
    unkernel: unkernelVersion,
    fingerprint: snapshot.fingerprint,
    cpus: snapshot.cpus,
    file: `${name}.snapshot`,
    sha256: snapshot.sha256,
    size: snapshot.bytes,
    encoding: 'gzip',
    made: madeWith(spec),
    profile: report.profile,
    gate: report.engines,
  };
  writeFileSync(join(outDir, `${name}.snapshot.json`), `${JSON.stringify(record, null, 2)}\n`);
}
writeFileSync(join(outDir, `${app}.profile.json`), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
console.log('PASS');
