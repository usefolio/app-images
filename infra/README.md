# The infrastructure of a deployment

This folder is the record of each thing outside this repository that a deployment of the app images needs. It is
also the way to make those things again, for another account or with other names.

A deployment is one names file, `<brand>.env`. `folio.env` is Folio's. `example.env` has the form.

## What a deployment has

| # | Thing | Made by | Its record |
| --- | --- | --- | --- |
| 1 | An R2 bucket of its own (`BUCKET`). Nothing else is in it. | `setup.sh` | `<brand>.env` |
| 2 | The CORS rule of the bucket: a page of each site can read (`GET`, `HEAD`) with a `Range` header, and can read `Content-Range`. | `setup.sh` | `cors.json` |
| 3 | A host name of the bucket (`HOST`) in a Cloudflare zone (`ZONE_NAME`), TLS 1.2 or later. Each file of the bucket is public at `https://<HOST>/<name>`. The host gives no list of the bucket. | `setup.sh` | `<brand>.env` |
| 4 | The file `check.txt` (3 bytes) in the bucket, for `check.sh` | `setup.sh` | `setup.sh` |
| 5 | The repository variable `DEPLOYMENT` (the name of the names file without `.env`) | a person, one time | this table |
| 6 | The repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. The token can do one thing: read and write the objects of the bucket. | a person, one time | this table (the names only) |
| 7 | Only in a zone that has a Worker on each name: a route `<HOST>/*` with no Worker (below) | a person, one time | this table |

The bucket has no public `r2.dev` address, no lifecycle rule and no event. The zone has no cache rule for the host:
Cloudflare does not keep an image in its cache, and each read goes to R2.

## Make it

1. Sign in: `npx wrangler login` (or set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`).
2. Copy `example.env` to `<brand>.env` and change the three names. The zone must be in the account.
3. Run the set-up. The id of the zone is on the Overview page of the zone.

   ```sh
   CLOUDFLARE_ZONE_ID=<id> sh infra/setup.sh infra/<brand>.env
   ```

4. Wait some minutes for the certificate of the host. Then run the check. It needs no sign-in.

   ```sh
   sh infra/check.sh infra/<brand>.env
   ```

5. In the repository: set the variable `DEPLOYMENT` to `<brand>`. Make an R2 API token for the bucket with the
   permission "Object Read & Write" (Cloudflare, R2, "Manage API tokens"), and put its token value and the account
   id into the two secrets. Do not put them in a file.

A second run of `setup.sh` changes nothing. A repository with no `DEPLOYMENT` variable builds and checks its images
and puts them nowhere.

## What the check shows

`check.sh` reads `check.txt` through the host as a browser page of another site does:

1. A range request answers `206` with the bytes of the range.
2. The answer has `Access-Control-Allow-Origin: *`.
3. The page can read `Content-Range`, and it names the part and the size.
4. The host gives no list of the bucket.

## A zone with a Worker on each name

A Worker with a route for each name of a zone (`*.<zone>/*`) answers in the place of the host of a bucket in that
zone. Measured on 15 December 2026: a host of this bucket below `*.dev.folioapps.net/*` gave the Worker's own `404`,
not the file. `check.sh` fails in that state.

Such a zone needs one more thing, before the Worker gets its route: a route for the host with no Worker. The most
specific route is the one that Cloudflare uses.

- In the Cloudflare pages: the zone, "Workers Routes", "Add route", route `<HOST>/*`, Worker "None".
- With the API: `POST /zones/<zone id>/workers/routes` with the body `{"pattern": "<HOST>/*"}`. The token needs the
  permission "Workers Routes: Edit" for the zone.

wrangler has no command for a route with no Worker, so `setup.sh` does not make it.

## Folio's deployment

| Name | Value |
| --- | --- |
| Bucket | `folio-app-images` |
| Host | `images.folioapps.net` |
| Zone | `folioapps.net` (the domain of the apps; never a name of the domain of the workspaces) |
| Made | 15 December 2026, with `setup.sh`; `check.sh` passes |
| Variable and secrets (5, 6) | Not set yet. The image of commit `94798ab` was put by hand with `tools/upload.sh`. |
| Route with no Worker (7) | Not made yet. It is necessary before the production Worker of the apps gets the route `*.folioapps.net/*`. Today only the staging Worker has a route (`*.dev.folioapps.net/*`), and it does not include the host. |

One bucket serves staging and production: a file never changes, and its name has the start of its SHA-256.
