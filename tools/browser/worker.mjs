// The guest of the image factory, in a dedicated Worker of a page that is not cross-origin isolated (as the File Browser of
// Folio). tools/snapshot.mjs bundles it with esbuild and drives it with messages.
//
// The guest has the mounts of the app runner of Folio, and no branch: `/workspace` is an empty memory file system, and
// `/project` has the project of the check (a memory file system whose entries have no inode number, so unkernel makes
// each one from the path inside `/project`, as rule UK-15 of the runner says). The server starts in `/project`, as the
// runner starts it (UE-10, UE-67). A snapshot made here then fits a restore in the runner.
import { createKernel, decodeSnapshot, encodeSnapshot, MemoryFs } from 'unkernel';

let vm = null;
let project = null;
const lines = [];
const log = (line) => {
  lines.push(String(line));
  if (lines.length > 200) lines.shift();
};

/** The `Fs` of `/project`: the calls of a memory file system, and each answer with no `ino` and no `dev`. */
function noInodes(fs) {
  const plain = (entry) => {
    const { ino: _ino, dev: _dev, ...rest } = entry;
    return rest;
  };
  const file = (f) => ({
    read: (offset, length) => f.read(offset, length),
    ...(f.write ? { write: (offset, data) => f.write(offset, data) } : {}),
    ...(f.getattr ? { getattr: async () => plain(await f.getattr()) } : {}),
    ...(f.setattr ? { setattr: (attr) => f.setattr(attr) } : {}),
    ...(f.fsync ? { fsync: () => f.fsync() } : {}),
    ...(f.close ? { close: () => f.close() } : {}),
  });
  const view = {
    getattr: async (path) => plain(await fs.getattr(path)),
    readdir: async (path) => (await fs.readdir(path)).map(plain),
    open: async (path, flags) => file(await fs.open(path, flags)),
  };
  for (const name of ['mkdir', 'symlink', 'readlink', 'remove', 'rename', 'link', 'setattr', 'statfs']) if (fs[name]) view[name] = (...args) => fs[name](...args);
  if (fs.create) view.create = async (path, mode) => file(await fs.create(path, mode));
  return view;
}

const quote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;
const exec = async (command, { user, timeoutMs = 300_000 } = {}) => {
  const started = performance.now();
  const r = await Promise.race([
    vm.exec('sh', ['-c', command], user ? { user } : {}),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${command.slice(0, 80)}`)), timeoutMs)),
  ]);
  return { exitCode: r.exitCode, text: `${r.stdout}${r.stderr}`.trim(), ms: Math.round(performance.now() - started) };
};

/** A request of the guest's loopback; the answer's status and its text (at most 64 KiB). */
async function guestGet(url) {
  const answer = await vm.fetch(url, { signal: AbortSignal.timeout(15_000) });
  const text = (await answer.text()).slice(0, 65536);
  return { status: answer.status, text };
}

/** Wait for the first answer of the server below 500: the time from `from`, or 0 when there is none in `limitMs`. */
async function firstAnswer(port, path, from, limitMs) {
  while (performance.now() - from < limitMs) {
    try {
      const answer = await vm.fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) });
      await answer.arrayBuffer();
      if (answer.status > 0 && answer.status < 500) return Math.round(performance.now() - from);
    } catch {
      // not there yet
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  return 0;
}

async function boot({ image, guest, files, restore }) {
  project = new MemoryFs();
  for (const [path, body] of Object.entries(files ?? {})) {
    const parts = path.split('/');
    if (parts.length > 1) project.mkdirp(`/${parts.slice(0, -1).join('/')}`);
    project.writeFile(`/${path}`, body);
  }
  const started = performance.now();
  vm = await createKernel({
    // The distro of the runner: the image read only, with its SHA-256 (unkernel's identity of the disk does not hold the
    // address), all of it in one streaming request.
    distro: { kind: 'http', url: image.url, readOnly: true, sha256: image.sha256, prefetch: image.size },
    mounts: { '/workspace': new MemoryFs(), '/project': noInodes(project) },
    memoryMiB: guest.memoryMiB,
    cpus: guest.cpus,
    worker: true,
    log,
    ...(restore ? { restore } : {}),
  });
  return { bootMs: Math.round(performance.now() - started), fingerprint: vm.fingerprint ?? null, transport: vm.transport ?? null };
}

const handlers = {
  /** A cold start: the guest, the check's project at /project, the tmpfs of each state folder, the server; the times. */
  async cold({ image, guest, server, check }) {
    const booted = await boot({ image, guest });
    const who = await exec('id -un; ip -o link | cut -d: -f2 | tr -d " " | tr "\\n" " "');
    const [account, links] = who.text.split('\n');
    const env = Object.entries(server.env ?? {}).map(([name, value]) => `export ${name}=${quote(value)};`).join(' ');
    // The project of the check, made by the app in the guest, then copied to /project.
    const prepared = await exec(`${env} rm -rf /tmp/check && mkdir -p /tmp/check && cd /tmp/check && ${check.prepare} > /tmp/prepare.log 2>&1 && cp -a /tmp/check/${check.dir}/. /project/ && echo prepared`);
    if (!/prepared/.test(prepared.text)) throw new Error(`the preparation of the check: ${(await exec('tail -20 /tmp/prepare.log')).text}`);
    for (const state of server.stateDirs ?? []) {
      const made = await exec(`mkdir -p -- /project/${state} && mount -t tmpfs -o mode=0777 tmpfs /project/${state} && echo ok`, { user: 'root' });
      if (made.exitCode !== 0) throw new Error(`the tmpfs of ${state}: ${made.text}`);
    }
    // The start of the runner (UE-10): the account of the image, a daemon with no pipe, in FOLIO_LAUNCH_DIR.
    const started = performance.now();
    // The same line as the runner's (UE-10, UE-12): the log and the exit file of the runner, which it reads after a restore.
    const run = await exec(`${env} export FOLIO_LAUNCH_DIR=/project; . /etc/profile 2>/dev/null; cd -- "$FOLIO_LAUNCH_DIR" || exit 71; rm -f /tmp/folio-app.exit; (setsid nohup sh -c 'sh -c "$1"; echo $? > /tmp/folio-app.exit' sh ${quote(server.command)} > /tmp/folio-app.log 2>&1 < /dev/null &); echo started`);
    if (run.exitCode !== 0) throw new Error(`the start command: ${run.text}`);
    const startMs = await firstAnswer(server.port, check.path, started, check.withinSeconds * 1000);
    if (!startMs) throw new Error(`the server did not answer in ${check.withinSeconds} s: ${(await exec('tail -20 /tmp/folio-app.log')).text}`);
    const memory = await exec("free -m | awk '/^Mem:/ {print $3}'");
    const stats = vm.stats?.() ?? {};
    return { ...booted, account, links: links.trim(), startMs, guestUsedMiB: Number(memory.text) || null, imageBytesRead: stats.block?.bytesRead ?? null };
  },
  /** The checks of the app's smoke list: each path, its status and a text that the answer has. */
  async smoke({ server, smoke }) {
    const results = [];
    for (const step of smoke) {
      const got = await guestGet(`http://127.0.0.1:${server.port}${step.path}`).catch((error) => ({ status: 0, text: String(error?.message ?? error) }));
      const ok = got.status === step.status && (!step.contains || got.text.includes(step.contains));
      results.push({ path: step.path, status: got.status, ok, ...(ok ? {} : { start: got.text.slice(0, 600) }) });
    }
    return results;
  },
  /** The snapshot of the running guest: drop the file cache, save, encode, gzip, and send it to the tool. */
  async snapshot({ uploadUrl }) {
    await exec('sync; echo 3 > /proc/sys/vm/drop_caches; echo dropped', { user: 'root' });
    let t = performance.now();
    const saved = await vm.snapshot();
    const snapshotMs = Math.round(performance.now() - t);
    t = performance.now();
    const encoded = encodeSnapshot(saved);
    const gz = await new Response(new Blob([encoded]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const gzipMs = Math.round(performance.now() - t);
    const put = await fetch(uploadUrl, { method: 'POST', body: gz });
    if (!put.ok) throw new Error(`the upload of the snapshot: ${put.status}`);
    return { snapshotMs, gzipMs, encodedBytes: encoded.length, bytes: gz.byteLength, fingerprint: saved.fingerprint, cpus: saved.cpus ?? 1 };
  },
  /** A restore of a snapshot file (gzip), with the check's project at /project; the time to the first answer. */
  async restore({ image, guest, server, check, files, snapshotUrl }) {
    let t = performance.now();
    const response = await fetch(snapshotUrl);
    if (!response.ok) throw new Error(`the snapshot file: ${response.status}`);
    const saved = decodeSnapshot(new Uint8Array(await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()));
    const readMs = Math.round(performance.now() - t);
    t = performance.now();
    const booted = await boot({ image, guest, files, restore: saved });
    // The runner's file event for each file of /project after a restore (UK-13): chown to the owner, as the account.
    await exec("cd /project && find . -path './.*' -prune -o -print | while read -r p; do chown -h 1000:1000 \"$p\" 2>/dev/null; done; echo done", { user: '1000' });
    const answerMs = await firstAnswer(server.port, check.path, t, 10_000);
    return { readMs, ...booted, answerMs };
  },
  /** The files of /project (the check's project), for a restore with the same project. */
  async projectFiles() {
    const out = {};
    const walk = async (dir) => {
      for (const entry of await project.readdir(dir)) {
        const path = `${dir === '/' ? '' : dir}/${entry.name}`;
        if (entry.type === 'dir') await walk(path);
        else if (entry.type === 'file') out[path.slice(1)] = new TextDecoder().decode(project.readFile(path));
      }
    };
    await walk('/');
    return out;
  },
  async stop() {
    if (!vm) return true;
    await exec('sync; poweroff -f', { user: 'root', timeoutMs: 5000 }).catch(() => {});
    await Promise.resolve(vm.stop?.()).catch(() => {});
    vm = null;
    return true;
  },
  logs: () => lines.slice(-30),
};

self.onmessage = async (event) => {
  const { id, method, args } = event.data;
  try {
    self.postMessage({ id, ok: true, value: await handlers[method](args ?? {}) });
  } catch (error) {
    self.postMessage({ id, ok: false, error: String(error?.stack ?? error?.message ?? error).slice(0, 2000), logs: lines.slice(-12) });
  }
};
