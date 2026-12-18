// Start an image in unkernel with no network, start the app as its app.json says, and ask its server for one page.
//
//   node --experimental-wasm-jspi tools/boot-check.mjs <app> <image.erofs> [--compile-cache <cache.tar>]
//
// It ends with 0 when the server answers with the expected status. It prints the times as one JSON line.
//
// --compile-cache <cache.tar>: also make a Node.js compile cache of the server's start. The server starts with
// NODE_COMPILE_CACHE in a folder of the guest's memory. After its first answer it gets SIGUSR2, writes its cache and
// ends (a module given by NODE_OPTIONS --import does that). The folder comes back as a tar for
// tools/add-compile-cache.sh. The cache is made in unkernel, as the guest runs the app, not on the build host.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKernel } from 'unkernel';

const [app, image] = process.argv.slice(2);
if (!app || !image) { console.error('usage: boot-check.mjs <app> <image.erofs> [--compile-cache <cache.tar>]'); process.exit(2); }
const cacheAt = process.argv.indexOf('--compile-cache');
const cacheOut = cacheAt > 0 ? process.argv[cacheAt + 1] : '';
if (cacheAt > 0 && !cacheOut) { console.error('--compile-cache needs a file'); process.exit(2); }
const here = dirname(fileURLToPath(import.meta.url));
const spec = JSON.parse(readFileSync(resolve(here, '..', 'apps', app, 'app.json'), 'utf8'));
const { server, guest, check } = spec;
const quote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;
const env = Object.entries(server.env ?? {}).map(([name, value]) => `export ${name}=${quote(value)};`).join(' ');

const t0 = Date.now();
// No `net` option: the guest has the loopback device only.
const vm = await createKernel({ distro: resolve(image), memoryMiB: guest.memoryMiB, cpus: guest.cpus });
const times = { guestUpMs: Date.now() - t0 };
const sh = async (command, { user, timeoutMs = 300_000 } = {}) => {
  const t = Date.now();
  const r = await vm.exec('sh', ['-c', command], { ...(user ? { user } : {}), signal: AbortSignal.timeout(timeoutMs) });
  return { exitCode: r.exitCode, text: (r.stdout + r.stderr).trim(), ms: Date.now() - t };
};
const stop = async (code) => {
  try { vm.write('poweroff\n'); await Promise.race([vm.exited, new Promise((done) => setTimeout(done, 10_000))]); } catch { /* the guest is gone */ }
  process.exit(code);
};
const fail = async (why, detail = '') => { console.error(`FAIL: ${why}\n${detail}`); await stop(1); };

// 1. The guest: who runs, and which devices of the network it has.
const who = await sh('id -un; ip -o link | cut -d: -f2 | tr -d " " | tr "\\n" " "');
const [user, links] = who.text.split('\n');
if (who.exitCode !== 0) await fail('the guest does not run a command', who.text);
if (links.trim() !== 'lo') await fail(`the guest has a network device: ${links}`);

// 2. A project for the check, in the guest's memory.
const project = '/tmp/check';
const prepared = await sh(`${env} mkdir -p ${project} && cd ${project} && ${check.prepare}`);
if (prepared.exitCode !== 0) await fail('the preparation of the check failed', prepared.text.slice(-2000));
times.prepareMs = prepared.ms;
const dir = `${project}/${check.dir}`;
for (const state of server.stateDirs ?? []) {
  const mounted = await sh(`mkdir -p ${dir}/${state} && mount -t tmpfs -o mode=0777 tmpfs ${dir}/${state}`, { user: 'root' });
  if (mounted.exitCode !== 0) await fail(`no tmpfs over ${state}`, mounted.text);
}

// With --compile-cache: a cache folder in memory, and a module that writes the cache and ends the server at SIGUSR2.
let cacheEnv = '';
if (cacheOut) {
  const flusher = "import module from 'node:module'; process.on('SIGUSR2', () => { module.flushCompileCache?.(); process.exit(0); });";
  const made = await sh(`rm -rf /tmp/kw-compile-cache && mkdir -p /tmp/kw-compile-cache && printf '%s\\n' ${quote(flusher)} > /tmp/kw-flush.mjs && chmod -R a+rwX /tmp/kw-compile-cache /tmp/kw-flush.mjs`, { user: 'root' });
  if (made.exitCode !== 0) await fail('no folder for the compile cache', made.text);
  cacheEnv = 'export NODE_COMPILE_CACHE=/tmp/kw-compile-cache NODE_OPTIONS=--import=/tmp/kw-flush.mjs;';
}

// 3. The server, as a daemon with no pipe to the host (so that it also lives through a save and a restore).
const started = Date.now();
const start = await sh(`${env} ${cacheEnv} export FOLIO_LAUNCH_DIR=${dir}; cd "$FOLIO_LAUNCH_DIR" && (setsid nohup ${server.command} > /tmp/server.log 2>&1 < /dev/null &); sleep 0.2; echo started`);
if (start.exitCode !== 0) await fail('the server did not start', start.text);

// 4. One request.
let status = 0;
while (Date.now() - started < check.withinSeconds * 1000) {
  try {
    const answer = await vm.fetch(`http://127.0.0.1:${server.port}${check.path}`, { signal: AbortSignal.timeout(5000) });
    status = answer.status;
    await answer.arrayBuffer();
    if (status === check.status) break;
  } catch { /* not there yet */ }
  await new Promise((done) => setTimeout(done, 500));
}
times.serverAnswersMs = Date.now() - started;
if (status !== check.status) await fail(`the server answered ${status || 'nothing'} in ${check.withinSeconds} s, not ${check.status}`, (await sh('tail -30 /tmp/server.log')).text);

// With --compile-cache: the server writes its cache and ends; the folder comes back as a tar.
if (cacheOut) {
  const ended = await sh('pkill -USR2 -x node; for i in $(seq 1 300); do pgrep -x node > /dev/null || exit 0; sleep 0.1; done; exit 1', { user: 'root' });
  if (ended.exitCode !== 0) await fail('the server did not end at SIGUSR2', (await sh('tail -30 /tmp/server.log')).text);
  const tar = await vm.exec('tar', ['-cf', '-', '-C', '/tmp/kw-compile-cache', '.'], { user: 'root', encoding: 'buffer' });
  if (tar.exitCode !== 0) await fail('no tar of the compile cache', Buffer.from(tar.stderr).toString());
  const files = (await sh('find /tmp/kw-compile-cache -type f | wc -l')).text.trim();
  if (!(Number(files) > 0)) await fail('the compile cache is empty', (await sh('tail -30 /tmp/server.log')).text);
  writeFileSync(cacheOut, tar.stdout);
  times.compileCache = { files: Number(files), bytes: tar.stdout.length };
}

console.log(JSON.stringify({ app, user, links: links.trim(), status, ...times }));
console.log('PASS');
await stop(0);
