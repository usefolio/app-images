# App images

Images of apps that run in the browser tab of a Folio workspace, in [unkernel](https://www.npmjs.com/package/unkernel).

An image is one file: the read-only root file system of one app. It holds Alpine Linux, the programs that the app
needs, and the app. The programs are for arm64, because unkernel runs arm64 Linux programs. An image has no kernel in
it, and it does not depend on an unkernel release.

## What is here

| Path | What it is |
| --- | --- |
| `apps/<app>/app.json` | The base of the tools root, the start command, the port, the memory, and the check of the app |
| `apps/<app>/Dockerfile` | The root of the app: a base fixed by its digest, each package fixed by its version, the install steps. The same file gives an OCI image. |
| `apps/<app>/package.json`, `package-lock.json` | The npm packages of the app. The lock file fixes each version. |
| `tools/build-image.sh` | Builds the image of one app |
| `tools/build-mkfs.sh` | Compiles `mkfs.erofs` with zstd (unkernel reads erofs with zstd or LZMA) |
| `tools/make-erofs.sh` | Makes the erofs file system of a root and writes unkernel's distro header: the whole image in one streaming request at the open |
| `tools/add-compile-cache.sh` | Puts a Node.js compile cache (`app.json` `start.compileCache`) into the root of a build and makes the image again |
| `tools/boot-check.mjs` | Starts an image in unkernel with no network and asks the app's server for one page; with `--compile-cache`, also makes the compile cache of the server's start |
| `tools/snapshot.mjs`, `tools/browser/worker.mjs` | The profile, the snapshot and the gate of an image in Chromium, Firefox and WebKit (see "The snapshot") |
| `tools/guest/inittab` | The start table that unkernel needs in an image |
| `tools/upload.sh` | Puts the files of a build (an image, a snapshot) into the bucket of a deployment and reads them back through its host |
| `infra/` | The record of the infrastructure of a deployment (a bucket, its CORS rule, its host), and the scripts that make it and check it: [`infra/README.md`](infra/README.md) |

## The apps

| App | What it is |
| --- | --- |
| `hyperframes` | [HyperFrames](https://github.com/heygen-com/hyperframes) Studio (Apache-2.0), with Node.js |

## Build an image

On Linux on arm64, as root, with Docker (with buildx), `python3` and `curl`:

```sh
sudo sh tools/build-image.sh hyperframes /tmp/work
```

The result is `/tmp/work/hyperframes.erofs`. The script prints its SHA-256.

## Check an image

With Node.js 24.20 or later:

```sh
cd tools && npm ci && cd ..
node --experimental-wasm-jspi tools/boot-check.mjs hyperframes /tmp/work/hyperframes.erofs
```

The check starts the image with the memory and the CPU count of `app.json`, and with no network device. It starts the
app's server as `app.json` says. It passes when the server answers the expected status.

## What the workflow checks

For each app, on each change:

1. Two builds of the same commit give the same bytes, the second one with the clock one day later.
2. For an app with `start.compileCache`: one start of its server in unkernel makes a Node.js compile cache, and the
   image is made again with it (−3.5 s of the HyperFrames Studio's start in a browser). The record names the hash of
   the image before the cache (`baseSha256`), which two builds give, and the hash of the final image (`sha256`).
3. The image starts in unkernel with no network, and the app's server answers.
4. The profile, the snapshot and the gate in browsers (the job `snapshot`; see "The snapshot").

The workflow keeps the image as a build file, with the name `<app>-<first 16 characters of its SHA-256>.erofs`. The
SHA-256 is the identity of an image.

## Where the images are

A build of `main` puts the image into the bucket of the deployment (the job `publish`, `tools/upload.sh`), with `<name>.json` (the
record of the build) and `<name>.packages` (the Alpine packages that it has). Then it reads the image back through
the host and compares the SHA-256. A file of the bucket never changes: an image that is there with the same bytes is
left as it is, and an image that is there with other bytes fails the build.

Folio's images are at `https://images.folioapps.net/<name>.erofs`. A browser page of each site can read a part of an
image with a `Range` request. [`infra/README.md`](infra/README.md) has each thing that a deployment needs, and how to
make it again with other names.

A repository with no `DEPLOYMENT` variable (a fork, for example) builds and checks its images and puts them nowhere.

## The snapshot

The app runner of Folio starts an app's server in the person's browser tab. For a server with a slow start, it
restores a saved guest (a snapshot) in which the server already runs. `tools/snapshot.mjs` makes the snapshot of an
image and checks it, with the image in unkernel in real browsers (Playwright), on a page with no cross-origin isolation
(as the File Browser), and with no network:

```sh
cd tools && npm ci && npx playwright install chromium firefox webkit && cd ..
node tools/snapshot.mjs hyperframes /tmp/work/hyperframes.erofs --out /tmp/snapshot
```

1. **The profile** (Chromium): five cold starts; `startMs` is their median time from the start command to the first
   answer of the check's path.
2. **The snapshot**, only when `startMs` is above `snapshot.thresholdMs` of `app.json`: a cold start, the app's smoke
   steps (`app.json` `smoke`), no file cache (`drop_caches`), then unkernel's snapshot with gzip.
3. **The gate**, in Chromium, Firefox and WebKit: a cold start within `budget.startMs` and `budget.memoryMiB`, the smoke
   steps, and a restore of the snapshot that answers within 10 s and passes the smoke steps again. The snapshot is at
   most `budget.snapshotMiB`. A failure ends the run with no file.

The guest of the snapshot has the mounts of the runner: `/workspace` (empty here) and `/project`, with the project of
the check (`check.prepare`). The server starts in `/project`, as the runner starts it (rules UE-67 and UK-15 of Folio).
The runner restores the snapshot with the person's folder at `/project`, and gives the guest a file event for each file.

The files: `<app>-<sha16>-<unkernel version>.snapshot` (gzip) and its record `<…>.snapshot.json` (the SHA-256, the
size, the kernel's fingerprint, the start that made it (`made`), the profile and the gate). A snapshot is of one kernel
build, so of one unkernel version: the version of `tools/package.json`, which is the version of the runner. The runner
restores a snapshot only for its own unkernel version and for the start of its launch (`--check-record` checks that the
record names the start of `app.json`); else it starts the server cold.

**After a change of the unkernel version** (the same change as in the runner of Folio): run the workflow `snapshot` by
hand with the names of the images (for example `hyperframes-b9405de4299891ed`). It makes and checks a snapshot of each
image for the new version and puts it into the bucket. The images stay.

## The same commit, the same bytes

- The base is Alpine's own root for arm64, checked by its SHA-256.
- The lock file fixes each npm package.
- The file system has one fixed time for each file and one fixed UUID.

One limit: Alpine keeps only the newest build of a package in a release branch. So a build at a later date can get a
newer build of an Alpine package, and then a different hash. The file `<app>.packages` of a build lists the versions
that it has.

## What unkernel needs in an image

unkernel puts its own start programs over the image when it starts. The image needs three small things for them:

1. `/etc/inittab` with the lines of `tools/guest/inittab`.
2. `/usr/lib/kw-distro` with a name of small letters and digits.
3. An account `user` with the id 1000. Programs run as this account.

The file system has the label `kwroot`.

## Add an app

1. Make `apps/<app>/` with `app.json` and a `Dockerfile`. Copy the form of `apps/hyperframes/`.
2. Take the SHA-256 of the base of the tools root from Alpine's release page, the digest of the Dockerfile's base from
   `docker buildx imagetools inspect alpine:<version>`, and the version of each Alpine package from Alpine's index.
3. Give the image a UUID of its own.
4. Add the app's name to the list in `.github/workflows/build.yml`.
