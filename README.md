# TheLab

## `site/`

Cloudflare Worker: public site, membership, billing, and D1 database.

- Dev: `npm ci`, `cp .dev.vars.example .dev.vars` and fill it in (`AUTH_SECRET` and `ATTESTATION_SECRET`: `openssl rand -base64 32`; `EDGE_JWT_PRIVATE_KEY`: `openssl genpkey -algorithm ed25519 -outform DER | base64`), then `npm run db:local && npm run dev`
- Test: `npm ci && npm run typecheck && npm test && npm run test:browser`
- Style: `npm run format` formats with tabs; `npm run format:check` checks formatting. `npm run lint` checks code; `npm run lint:fix` applies safe fixes. Generated files are excluded.
- Test fixtures may use non-null assertions for values whose presence the test verifies; production code must narrow nullable values.
- Deploy: `npm run deploy` (type-checks and applies D1 migrations; needs secrets from `wrangler.jsonc`). Pushing changes under `site/` to `main` builds and tests the Worker, then runs `npm run deploy` through `.github/workflows/site.yml`. Set the `CLOUDFLARE_API_TOKEN` repository secret (account API token with Workers Scripts: Edit and D1: Edit) and `CLOUDFLARE_ACCOUNT_ID` repository secret.
- Types: TypeScript, checked by `npm run typecheck`. After changing `wrangler.jsonc` bindings or upgrading Wrangler, run `npm run types` and commit `worker-configuration.d.ts`. Browser scripts in `static/` stay plain JavaScript checked through JSDoc. Keep `src/lib.ts` row types in step with migrations; `test/schema.test.ts` compares them.
- HTML: server-only JSX via `site/src/html.ts`; use HTML attribute names (`class`, `for`). Values are escaped automatically, and unknown tags or attributes fail the type check.

## `edgeproxy/`

Go service on the LAN router: syncs fobs to door controllers, uploads swipes, serves the kiosk, and monitors printers.

- Test: `go vet ./... && go test -race ./...`
- Deploy: pushing changes under `edgeproxy/` to `main` runs the Go tests, then publishes `ghcr.io/thelab-ms/conwayedge`, joins the `thelab.ms` tailnet over GitHub OIDC as `tag:github`, and SSHes to `github@10.200.10.1` to pin the `edgeproxy` container to the build's OCI digest, update it, and stream its container logs into the runner while waiting for `GET /healthz` inside the container to return healthy. The router's `github` user must authorize the public key for the `ROUTER_SSH_PRIVATE_KEY` repository secret and be allowed to manage containers; `tag:github` must be allowed to reach the router on TCP 22. Run it with `/data` mounted and `CONWAYEDGE_WORKER_ISSUER`/`CONWAYEDGE_PUBLIC_URL` set.

## `access-controller/`

ESP32 door controller firmware.

- Test: `source network.env && cargo build --release` (see `network.env.example`)
- Deploy: `cargo run --release` over USB, or `./build-ota.sh` and `curl --data-binary @firmware.bin http://<device-ip>/ota`
