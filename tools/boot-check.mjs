// Start an image in unkernel with no network, start the app as its app.json says, and ask its server for one page.
//
//   node --experimental-wasm-jspi tools/boot-check.mjs <app> <image.erofs>
//
// It ends with 0 when the server answers with the expected status. It prints the times as one JSON line.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKernel } from 'unkernel';

const [app, image] = process.argv.slice(2);
if (!app || !image) { console.error('usage: boot-check.mjs <app> <image.erofs>'); process.exit(2); }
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

// 3. The server, as a daemon with no pipe to the host (so that it also lives through a save and a restore).
const started = Date.now();
const start = await sh(`${env} export FOLIO_LAUNCH_DIR=${dir}; cd "$FOLIO_LAUNCH_DIR" && (setsid nohup ${server.command} > /tmp/server.log 2>&1 < /dev/null &); sleep 0.2; echo started`);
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

console.log(JSON.stringify({ app, user, links: links.trim(), status, ...times }));
console.log('PASS');
await stop(0);
