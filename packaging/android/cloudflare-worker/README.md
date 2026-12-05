# Starling mod-build Cloudflare Worker

This Worker replaces the always-on Python gateway for the GitHub Actions build path. It preserves the launcher's HTTP contract:
- `POST /v1/build?version=0.9.0` with the raw mod bundle
- `GET /v1/job/<24-hex-job>` for queued/building/done/failed status
- `GET /v1/job/<24-hex-job>/lib` for the compiled native library
- `GET /v1/github/<32-hex-ask>` for the runner to fetch the sealed bundle

The Horizon `build.yml` workflow now accepts a one-time upload token, posts build status to the Worker, and uploads the library directly. The Worker verifies its SHA-256 and size before making the job downloadable. Both incoming bundles and compiled libraries are split into 1 MiB chunks and stored in the existing Workers KV namespace, so this setup does not require R2 or a payment method.

## One-time Cloudflare setup

Run these commands in a terminal with Node.js installed:

```sh
cd packaging/android/cloudflare-worker
npm exec --yes wrangler -- kv namespace create JOBS
```

Copy the KV namespace ID printed by the second command into `wrangler.toml`, replacing `REPLACE_WITH_KV_NAMESPACE_ID`.

Log in and add the GitHub credential:

```sh
npm exec --yes wrangler -- login
npm exec --yes wrangler -- secret put GITHUB_TOKEN
```

Use a fine-grained GitHub token restricted to `newgit56-arch/horizon1` with:
- Actions: Read and write
- Contents: Read
- Metadata: Read (GitHub grants this automatically)

Then deploy:

```sh
npm exec --yes wrangler -- deploy
```

Cloudflare prints a `workers.dev` URL. Test it by opening `https://YOUR-WORKER-URL/health`; it should return JSON with `"ok": true`.

## Connect Starling

Set Starling's native mod build server URL to the Worker origin (the `https://...` URL only, without a path). Do not remove the old URL until the Worker health check and an end-to-end build both pass.

## Required Horizon preparation

The first GitHub Actions base-cache build is separate from ordinary mod builds. The `base` workflow now runs automatically when `starling-mod-builds` changes. Wait for that run to finish successfully before testing the Worker.

## Secrets and safety

- Never commit `GITHUB_TOKEN`, paste it into chat, or add it to workflow inputs yourself. The Worker generates a per-build upload token.
- The Worker accepts mod bundles without interactive login to preserve launcher compatibility. Add Cloudflare rate limiting to `POST /v1/build` before making the URL public.
- KV entries expire automatically after 24 hours. The free Workers KV allowance has daily read/write and storage limits; each build uses multiple chunk writes and reads. If you hit those limits, wait for quota reset or use a different storage option.
- The Worker currently routes Starling 0.9.0 only. Change `GAME_VERSION` only when Horizon's `versions.json` and base cache are updated together.
