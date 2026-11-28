# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`
- **Valkey (queue broker):** `docker compose exec valkey valkey-cli ping` — expect `PONG`
- **MinIO (object storage):** `docker compose exec minio mc ready local` — expect the ready message; `minio-init` must show `Exited (0)` (bucket created)

`docker compose up -d` also starts the `video-worker` service (it consumes the queue, no HTTP port). It is part of the stack, not "the application server" rule above. Check it with `docker compose logs video-worker` — expect `Video worker started`.

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000`
- `video-worker` — video worker (same image and codebase, entrypoint `src/worker.ts`, `npm run start:worker:dev`), no port
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `mailpit` — SMTP `1025`, web UI `http://localhost:8025`
- `valkey` — Valkey 8 (BullMQ broker), port `6379`, `--maxmemory-policy noeviction`
- `minio` — S3-compatible storage, API `9000`, console `http://localhost:9001`; data in volume `minio-data`
- `minio-init` — one-shot job that creates the private bucket (`S3_BUCKET`, default `streamtube-videos`) and exits

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build
npm run start:worker:dev                 # Video worker in watch mode (what the video-worker service runs)
npm run start:worker:prod                # Video worker from the compiled build (node dist/worker)
npm run openapi:export                   # Regenerate openapi.json

npm test                                 # Unit + integration tests (serial: maxWorkers 1)
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (serial: maxWorkers 1)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database (and the same MinIO bucket and Valkey). They **must** run serially. Both Jest configs set `"maxWorkers": 1`, so the plain commands are already serial (`--runInBand` is equivalent and still fine):

```bash
docker compose exec nestjs-api npm test
docker compose exec nestjs-api npm run test:e2e
```

The full unit + integration run takes several minutes (it includes real ffprobe/ffmpeg runs and MinIO uploads): run it in background.

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `start:worker:dev`, `start:worker:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `setupFiles` also loads `test/setup-env.ts` (after `dotenv/config`), which forces `S3_PUBLIC_ENDPOINT=http://minio:9000` (signed URLs must be reachable from inside the container) and `QUEUE_PREFIX=bull-test` (test queues never mix with the running `video-worker`, which uses `bull`).
- `maxWorkers: 1` — suites share DB, bucket and broker; parallel runs deadlock or contaminate each other.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module
- Two entrypoints share the codebase: `src/main.ts` (HTTP API, `AppModule`) and `src/worker.ts` (video worker, `WorkerModule`, `NestFactory.createApplicationContext`, no HTTP server). Both import the root config and TypeORM setup from `src/config/root-modules.ts`, so a new config namespace must be added there once.

## Videos (Phase 03)

Plan and decisions: `docs/phases/phase-03-videos/phase-03-videos.md` and `docs/decisions/technical-decisions-phase-03-videos.md`.

### Modules

| Path | Role |
|---|---|
| `src/videos/` | `VideosModule` (HTTP): `videos.controller.ts`, `video-uploads.service.ts` (upload handshake), `videos.service.ts` (details/stream/download), entity `entities/video.entity.ts`, `slug.util.ts`, `pipes/parse-slug.pipe.ts`, `videos.exceptions.ts` |
| `src/videos/video-queue.module.ts` | Registers the `video-processing` queue + `VideoProcessingProducer` (used by API and worker) |
| `src/videos/video-processing.module.ts` | Worker side: `VideoProcessingProcessor`, `VideoProcessingService`, `VideoReconciliationService`; upserts the reconciliation scheduler on bootstrap |
| `src/storage/` | `StorageModule` — the only place that talks to the AWS SDK v3; two S3 clients (internal for operations, public only for signing); object keys in `video-object-keys.ts` |
| `src/queue/` | `QueueModule` — shared BullMQ connection (`BullModule.forRootAsync`) to Valkey; queue/job names in `queue.constants.ts` |
| `src/media/` | `MediaService` — `ffprobe` (metadata) and `ffmpeg` (thumbnail) via `execFile`, reading a signed URL; `InvalidMediaError` for unreadable media |
| `src/database/migrations/1793820510679-CreateVideos.ts` | Table `videos` (enum `video_status`, unique `slug`, FK `channel_id` → `channels` `ON DELETE CASCADE`) |

### Endpoints (all authenticated; owner-only — someone else's video answers `404 VIDEO_NOT_FOUND`, same as a missing one)

| Method | Route | Success | Purpose |
|---|---|---|---|
| POST | `/videos` | `201` | Creates the `draft` in the caller's channel, opens the S3 multipart, returns `id`, `slug`, `upload.part_size`, `upload.part_count` |
| POST | `/videos/:id/upload/part-urls` | `200` | Signed `UploadPart` URLs for 1–100 `part_numbers` |
| GET | `/videos/:id/upload/parts` | `200` | Parts already received (`ListParts`), to resume an upload |
| POST | `/videos/:id/upload/complete` | `202` | Completes the multipart, re-checks the real size, `draft → processing`, enqueues `process-video` |
| DELETE | `/videos/:id/upload` | `204` | Aborts the multipart and removes the draft |
| GET | `/videos/:slug` | `200` | Details + processing state; `thumbnail_url` signed when `ready`, `null` otherwise |
| GET | `/videos/:slug/stream` | `200` | `{ url, expires_in }` signed GET; the storage serves `Range` → `206` |
| GET | `/videos/:slug/download` | `200` | Same, with `Content-Disposition: attachment` (RFC 6266 `filename*` for non-ASCII names) |

Video bytes never go through the API: the client `PUT`s each part to the signed URL and plays/downloads from signed URLs. Error codes: `UNSUPPORTED_VIDEO_TYPE` 415, `VIDEO_TOO_LARGE` 422, `INVALID_PART_NUMBER` 422, `UPLOAD_INCOMPLETE` 422, `INVALID_VIDEO_STATE` 409, `VIDEO_NOT_READY` 409, `VIDEO_NOT_FOUND` 404. Full contract in `openapi.json` (regenerate with `npm run openapi:export`); runnable examples in `api.http` (steps 10–18, single-part file).

### Status cycle and processing

`draft → processing → ready | failed`, stored in `videos.status` (`failure_reason`: `INVALID_MEDIA` or `PROCESSING_FAILED`).

- Job `process-video` (`jobId = videoId`, 3 attempts, exponential backoff 10 s): `headObject` of the original → `ffprobe` → thumbnail at 10% of the duration, 1280 px wide, stored at `videos/{id}/thumbnail.jpg` → single update to `ready`. Worker concurrency is 1.
- Unreadable media → `UnrecoverableError` → `failed / INVALID_MEDIA` with no retry. Storage/network errors (including ffprobe HTTP or connection errors) stay retryable and end in `failed / PROCESSING_FAILED` after the last attempt.
- Every step is idempotent: a job for a video no longer `processing` is skipped.
- Job `reconcile-videos` (scheduler `reconcile-videos`, every 15 min): re-enqueues `processing` videos older than `VIDEO_PROCESSING_STALE_MINUTES` with no live job, and removes drafts older than `VIDEO_ABANDONED_UPLOAD_HOURS` (aborting the multipart from the `upload_id` stored in the DB — MinIO does not list multipart uploads by prefix).
- Storage keys: `videos/{id}/original` and `videos/{id}/thumbnail.jpg`, single private bucket.

### Environment variables

| Variable | Default | Notes |
|---|---|---|
| `S3_ENDPOINT` | `http://minio:9000` | Server-side S3 calls (Compose service name) |
| `S3_PUBLIC_ENDPOINT` | `http://localhost:9000` | Host used only to sign URLs handed to the client (tests: `http://minio:9000`) |
| `S3_REGION` / `S3_BUCKET` | `us-east-1` / `streamtube-videos` | |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | — (required) | Must match the MinIO root credentials in `.env` |
| `QUEUE_HOST` / `QUEUE_PORT` / `QUEUE_PREFIX` | `valkey` / `6379` / `bull` | Tests use `bull-test` |
| `VIDEO_MAX_SIZE_BYTES` | `10737418240` (10 GiB) | |
| `VIDEO_UPLOAD_PART_SIZE_BYTES` | `67108864` (64 MiB) | Minimum 5 MiB (S3 rule) |
| `VIDEO_UPLOAD_URL_TTL_SECONDS` / `VIDEO_PLAYBACK_URL_TTL_SECONDS` | `3600` / `14400` | |
| `VIDEO_ABANDONED_UPLOAD_HOURS` / `VIDEO_PROCESSING_STALE_MINUTES` | `24` / `60` | Reconciliation thresholds |
| `MEDIA_PROBE_TIMEOUT_MS` / `MEDIA_THUMBNAIL_TIMEOUT_MS` | `600000` / `120000` | ffprobe / ffmpeg timeouts |

### Worker operational notes

- On Windows bind mounts the worker's watch mode does not see file changes: after editing code used by the worker, run `docker compose restart video-worker`.
- API (`start:dev`) and worker (`start:worker:dev`) compile into the same `dist/` with `deleteOutDir: true`; a build of one can delete the other's output. If the worker logs `MODULE_NOT_FOUND`, restart it.
- Stopping the worker in dev logs `npm error signal SIGTERM` and `Exited (1)`: it is the `npm` wrapper, the Nest shutdown hooks still close queue, storage and DB connections.

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
