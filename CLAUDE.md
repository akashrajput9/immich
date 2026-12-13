# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repository

Immich monorepo (v3.4.x), a self-hosted photo/video manager. The `custom` branch is a local fork of upstream `main`; `deploy/` (untracked) holds a custom docker-compose that builds `server/Dockerfile` as `immich-server-custom:latest`. Commits follow conventional-commit style (`fix(server): ...`), enforced by CI on PRs.

Toolchain is pinned in [mise.toml](mise.toml) (node 24, pnpm 12, plus openapi-generator, extism, ffmpeg, etc.); each sub-project has its own `mise.toml` with tasks. pnpm workspace ([pnpm-workspace.yaml](pnpm-workspace.yaml)) covers server, web, e2e, docs, packages/*.

## Components

- `server/` — NestJS (v12) API + background workers, Postgres (Kysely, `@immich/sql-tools` for schema/migrations), Redis/BullMQ.
- `web/` — SvelteKit app, talks to server via `@immich/sdk`.
- `machine-learning/` — Python (uv, FastAPI) service for CLIP, face recognition, OCR; server calls it over HTTP.
- `mobile/` — Flutter app (Drift local DB, Pigeon, native code in `mobile/android|ios`).
- `open-api/` — generated spec `immich-openapi-specs.json` plus generators for the Dart SDK; `packages/sdk` is the generated TypeScript SDK; `packages/cli` is the CLI; `packages/plugin-sdk` / `plugin-core` are the WASM (Extism) plugin system.
- `e2e/` — end-to-end tests (vitest API tests, Playwright web tests) against a running stack. `docs/` — Docusaurus site. `i18n/` — translation JSON (Weblate; prettier-checked).

## Commands

Server (`cd server`):
- `pnpm test` (vitest unit); single file: `pnpm test src/services/asset.service.spec.ts`; by name: `pnpm test -t "name"`
- `pnpm test:medium` — medium tests with real Postgres (`test/medium`)
- `pnpm lint`, `pnpm check` (tsc), `pnpm format`, `pnpm check:code` (all three)
- `pnpm start:dev` — watch mode; `pnpm build`
- Migrations: `pnpm migrations:generate` (diff schema → migration), `migrations:create`, `migrations:run`, `migrations:revert`; uses `DB_URL` (default local postgres `immich`). Table prefix `futo_backups_` is ignored by the generator. Run `pnpm migrations:sync-order` / `verify-order` (CI checks order).
- After changing controllers/DTOs: build, then `mise run sync-open-api` (`node dist/bin/sync-open-api.js`) to regenerate `open-api/immich-openapi-specs.json`, then regenerate SDKs (`open-api/bin/generate-dart-sdk.sh`, and the TS SDK in `packages/sdk`). CI (`check-openapi.yml`) fails if out of sync. Likewise `mise run sql` (`sync-sql.js`) regenerates the `@GenerateSql` query snapshots.

Web (`cd web`): `pnpm dev` (port 3000), `pnpm test` (vitest), `pnpm test:medium` (playwright), `pnpm lint`, `pnpm check:svelte`, `pnpm check:typescript`, `pnpm check:code`.

E2E (`cd e2e`): `pnpm test`, `pnpm test:web`; needs the docker stack up.

Machine learning (`cd machine-learning`): uv-managed; `pytest` (e.g. `pytest test_main.py -k name`), `ruff`.

Root: `pnpm format:fix` formats `i18n/` only. Dev stack: `docker/docker-compose.dev.yml`.

## Server architecture

Layering under `server/src`: `controllers` (HTTP/websocket, thin) → `services` (all business logic; extend `BaseService`, which injects every repository) → `repositories` (one class per DB table/external dep; Kysely queries) with `schema/` defining tables, `dtos/` for request/response shapes (these drive the OpenAPI spec), and `queries/` holding generated SQL snapshots. Unit tests (`*.spec.ts` beside services) use mocked repositories from `test/` factories; medium tests use a real DB.

Entry points in `src/workers/`: `api` (HTTP), `microservices` (BullMQ job processors: thumbnails, metadata, ML, transcoding, library scan…), and `maintenance` (limited mode for restores/repairs). `app.module.ts` wires them; the same codebase runs as different processes/cluster workers. Background work goes through `job.service.ts` and `@OnJob` handlers; events between services use `@OnEvent`.

Fork-specific: `futo-backups.service.ts` and the `@futo-org/backups-orchestrator-*` packages integrate the FUTO backups feature (including a web UI package); `futo_backups_` DB tables are managed outside Immich's migrations.

## Gotchas

- Generated code (OpenAPI spec, `packages/sdk`, `mobile/generated/openapi`, `server/src/queries`) should be regenerated, not hand-edited.
- Mobile Dart OpenAPI generation applies patches from `open-api/patch/` — new DTO quirks may need a new patch.
- Translations: edit only `i18n/en.json`; other locales come from Weblate.
