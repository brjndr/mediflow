# Performance and scalability

The targets, build rules, runtime rules and resilience rules behind non-negotiables 2 and 5. Moved out of the root `CLAUDE.md` (#370), which keeps the budgets and the dependency policy and points here. Read it before work on the build, the API client, caching, lists over large data, live data or load tests.

## Performance Strategy

Goal: a fast, smooth, reliable application under heavy daily use. Capability comes first: pick the best library for each job and accept bundle weight where it earns its place. Performance is protected by code splitting, budgets, virtualization, caching and measurement, not by avoiding libraries.

### Targets

- **Devices and browsers:** mid-range hospital PCs (i3-class CPU, 8 GB RAM) on evergreen Chrome, Edge and Firefox (last 2 versions) over broadband or hospital LAN, and current phones and tablets (Chrome on Android, Safari on iOS) at the widths in Responsive Design. No IE and no legacy builds. The login page and app shell must also remain usable on a throttled Slow 4G connection.
- **Budgets (gzipped, enforced in CI):** initial JS <= 300 KB, any route chunk <= 150 KB, heavy lazy chunks (calendar, charts, editor, PDF preview) <= 250 KB each and never in the initial load, and total CSS <= 60 KB. A PR that adds more than 30 KB to any chunk must say why.
- **Lighthouse** (desktop preset on mid-range CPU throttling, plus one Slow 4G run for login and the shell) on login, the patient list and the encounter screen: LCP <= 2.5 s, INP <= 200 ms, CLS <= 0.1, TBT <= 300 ms.
  How it runs (#457): `pnpm lighthouse` builds the app with the mock API, serves it on port 4173 and audits the login page, the landing page, patients, appointments, encounters and reports (3 runs each, median), then the login page and the landing page again on Slow 4G. Config: `apps/web/lighthouserc.cjs`, `lighthouserc.slow4g.cjs` and the route list in `lighthouse.shared.cjs`; reports go to `apps/web/.lighthouseci*` (git-ignored) and CI uploads them as `lighthouse-reports-<n>`. In CI the three configs (desktop, Slow 4G, phone) run as three parallel jobs, each with `lhci autorun --config=<file>`; `pnpm lighthouse` runs all three in turn. It needs Chrome (set `CHROME_PATH` to Playwright's Chromium locally); a local run on the dev machine is slow, so try one route with `pnpm --filter web exec lhci autorun --config=lighthouserc.cjs --collect.url=<url> --collect.numberOfRuns=1`. CLS fails the job at the target; LCP warns at 2.5 s and fails at 2.8 s, because identical builds measured 2.4 to 2.6 s on a CI runner (#819; five runs, median). Because the mock API (MSW) runs in the page and adds about 2 s of scripting, TBT and the request count only warn at the targets and fail at ceilings that catch a regression; INP cannot be measured in a lab run, so TBT stands in. Slow 4G has no number in this document: its limit is LCP 4 s as a target and 7 s as the failure. TBT is the noisiest number on a shared runner (#1139: the same commit gave 871 ms and 4,592 ms on the login page, and one route sat near 8,300 ms on three runs of a PR that did not touch it), so its error ceiling is 15,000 ms in all three configs and every config takes the median of five runs. The ceiling catches a main-thread freeze of seconds, not a 1 s regression: a small one is seen on the nightly run and in the TBT warning, not as a failed PR. LCP, CLS and the request count are deterministic enough to stay hard errors. Tighten the ceilings once CI shows what the runner measures. Each Lighthouse job prints the runner's BenchmarkIndex and the TBT median per URL in its run summary (`scripts/lighthouse-summary.mjs`, #1150, report only); the spread and the calibration target for #1148 are under Runner spread below. Add a screen to the main flow by adding its URL to `lighthouse.shared.cjs`.

  **Runner spread (#1157).** 75 runs of the CI workflow, 2026-11-26 to 2026-11-30, all after the mock's start-up work was cut (#1174, #1176): 71 desktop, 74 Slow 4G and 72 phone jobs. Older runs measured a much slower mock and are not counted. The figures are the job summaries; a job with a page that has fewer than five reports (a cancelled or broken run) is left out, and a page such a run never reached has no value, so a desktop row holds 69 to 71. They are pull request runs, so the branches' own code is a part of the spread.

  | Job     | BenchmarkIndex of the job: min | p10   | median | p90   | max   |
  | ------- | ------------------------------ | ----- | ------ | ----- | ----- |
  | Desktop | 2,341                          | 2,538 | 2,978  | 4,003 | 4,337 |
  | Slow 4G | 2,422                          | 2,475 | 2,983  | 4,125 | 4,447 |
  | Phone   | 2,349                          | 2,486 | 2,950  | 3,763 | 4,298 |

  TBT in ms (each value is a job's median of five). The last four columns are the median TBT of the jobs whose runner fell in that BenchmarkIndex band:

  | Job and page          | min | median | p90   | max   | under 2,750 | 2,750 to 3,249 | 3,250 to 3,749 | 3,750 and up |
  | --------------------- | --- | ------ | ----- | ----- | ----------- | -------------- | -------------- | ------------ |
  | Desktop, login        | 8   | 72     | 101   | 132   | 96          | 65             | 20             | 11           |
  | Desktop, landing page | 185 | 869    | 1,330 | 1,448 | 1,222       | 817            | 661            | 494          |
  | Desktop, patients     | 82  | 219    | 343   | 383   | 327         | 206            | 145            | 105          |
  | Desktop, appointments | 98  | 323    | 601   | 698   | 555         | 306            | 190            | 131          |
  | Desktop, encounters   | 93  | 247    | 382   | 418   | 365         | 234            | 148            | 130          |
  | Desktop, reports      | 146 | 296    | 467   | 515   | 436         | 285            | 212            | 170          |
  | Slow 4G, login        | 4   | 45     | 103   | 142   | 98          | 44             | 19             | 12           |
  | Slow 4G, landing page | 149 | 711    | 1,168 | 1,264 | 1,111       | 711            | 518            | 390          |
  | Phone, login          | 8   | 61     | 94    | 118   | 90          | 45             | 17             | 16           |
  | Phone, patients       | 71  | 198    | 350   | 385   | 327         | 178            | 132            | 106          |
  | Phone, encounters     | 79  | 202    | 356   | 396   | 341         | 185            | 130            | 111          |

  The runner's BenchmarkIndex moves by 1.9x and explains most of the TBT spread: the rank correlation between the two is -0.86 to -0.95 on every page of every job, and from the slowest band to the fastest the median TBT falls by 2.5x to 9x. The worst TBT seen is 1,448 ms (desktop landing page), against the 15,000 ms error ceiling and the 7,824 ms of the first six runs (#1171, before the mock was made faster).

  Calibration target for #1148: **BenchmarkIndex 3,000**, the median of all three jobs. All three configs set `cpuSlowdownMultiplier` to 4, so a calibrated run uses `4 * BenchmarkIndex / 3000`: about 3.1 on the slowest runner seen and 5.9 on the fastest, and unchanged on a median runner, so today's typical numbers and the LCP limits keep their meaning. It replaces the 3,500 proposed from six runs. Not yet tried: whether the scaled multiplier narrows the spread as far as the correlation suggests (it moves LCP too), so measure that in #1148 before lowering a ceiling.
  Nightly run (#1036): a merge to main does not run Lighthouse, so `.github/workflows/lighthouse-nightly.yml` runs the same three jobs and ceilings against main at 21:30 UTC each night, and on demand from the Actions tab (`workflow_dispatch`, with an optional `ref`). It uploads `lighthouse-nightly-<n>` (kept 30 days) and fails on a breach; the run summary names the audited commit, so the first red night and the last green one bound the commits that moved the number. For a baseline for a failing PR, start the workflow on `main` and compare its report with the PR's.
  Phone run (#138): `lighthouserc.mobile.cjs` audits login, patients and encounters with the mobile form factor (360 px screen, touch, a good 4G connection, CPU slowed 4 times) against the same targets, with LCP warning at 2.5 s and failing at 2.8 s as in the desktop run (#1118: its median sat at 2.5 s, 2496 to 2545 ms, on PRs that did not touch the page; no single request was found to cut, so the limit was split, not removed); its reports are in `apps/web/.lighthouseci/mobile`, inside the folder CI already uploads.
  What the phone LCP was waiting for (#1174). The LCP element on `/patients` is static text, so the 6 s of render delay was main-thread work, and nearly all of it came from the mock API, not from the app. Measured on a dev machine with a production build, the mock on, CPU slowed 4 times and a 360 px screen, five runs each, time until the intro paragraph is in the page: median 4,633 ms before, 2,500 ms after (range 4,463 to 4,908 before, 2,265 to 2,613 after). Two changes, each measured alone: sample data built when first read instead of at start-up (`mocks/lazy.ts`: the 12,000 patients, the appointments and the inventory; median 4,673 to 4,164 ms), and one handler ahead of the rest that sends every request that is not under `/api/` straight to the network. MSW offers a request to each handler in turn and reads the cookies and parses the URL for every one, so each script chunk, stylesheet and font of a page cost a pass over the 500 handlers (about 2 s of the profile); both changes are to the mock, so the real API pays none of this and gains nothing from them. The app itself spends little before first render (about 60 ms in `app-core`, 25 ms in the entry chunk). Absolute figures are from this machine; the CI medians of the phone job will show the real size of the gain, and the LCP limits stay as they are (#1151, #1148). What was left was the mock's own start-up: building the handler objects (about 220 ms at this throttle) and the API requests, which still walk the handler list in order. Both are now gone too (#1176): in the browser the mock registers the sign-in and session handlers and one handler for every other API path (`mocks/lazy-api.ts`). That one reads the first path segment, imports and builds only the handler files that answer it (`mocks/handler-groups.ts`, whose segments a test checks against the real handlers) and hands the request to them, with the whole list as the fallback for a segment it does not know. The tests and `node.ts` still use the full list. Handler files go into chunks (`mock-patients`, `mock-home` and `mock-core` in `vite.config.ts`, a file each for the rest) so a page does not pay a request for each file. Same method as above (production build, mock on, CPU 4 times slower, 360 px, five runs, LCP): `/patients` median 2,276 ms before, 1,436 ms after (range 1,332 to 1,608), and the home page 2,316 before and 1,484 after; the request count went from 59 to 65 on `/patients` and from 68 to 72 on the home page, which is the ceiling (CI counted 73 on the home page, so the start-up files were merged into `mock-core` and the `api.ts` and `schemas.ts` of the features with a home tile, and their hooks, went into the `home-widgets` chunk like the tiles' other hooks: the home page then makes about 60 requests and `/patients` about 53): a new request on the home page needs a chunk merged. A link is opened only after the files that register link owners are loaded (`loadLinkOwners`), and merging the start-up modules `db`, `browser` and the handler list into one chunk broke the page (a cycle between chunks), so only `lazy` and `respond` are merged. Mock only: the real API is untouched.

- **Memory:** page sizes of 25 to 100 rows (virtualize beyond about 100 rendered rows), React Query `gcTime` of 5 minutes, and a flat JS heap across a 30-minute soak test. The soak is `pnpm --filter web soak [minutes] [url]` (`apps/web/scripts/soak.mjs`) against the preview build: it moves between six routes, forces a garbage collection before each heap reading and fails when the last quarter's median heap is more than 20% above the first quarter's. It is run by hand before a release, not in CI. The grid keeps a 10,000-row list to a screenful of rows in the DOM (`DataGrid.test.tsx`, virtualisation).

### Audit status (H-01, #138)

Checked in CI on every PR: the bundle budgets (`pnpm budget`), the desktop, Slow 4G and phone Lighthouse runs, virtualisation of 10,000 rows. Left for staging, which does not exist yet (#56): LCP, INP and CLS measured against the real API on the deployed build (web-vitals reports by tenant and route), a Lighthouse run without the mock's scripting cost (then tighten the TBT and request-count ceilings), and the first 30-minute soak recorded here with its figures.

- **Requests:** at most 20 requests on first load. The session bootstraps in one request, and there are no request waterfalls before first render.

### Build

- Vite `target: es2022` with no legacy plugin, and a `browserslist` that matches the device targets.
- Every route is lazy. Split only stable vendor libraries (react, react-dom, router, query) into a vendor chunk for long-term caching. Mark packages `sideEffects: false` and avoid wildcard re-exports of large modules.
- No source maps in production (upload them to the error tracker only). Strip `console` and `debugger` in production builds.
- Brotli at the CDN, immutable hashed assets, and `modulepreload` only for the critical login-to-app chunks.
- Non-critical code (Sentry, web-vitals) loads with a dynamic import after first paint (`requestIdleCallback`).
- CI fails when a budget is exceeded and reports the size change for each PR in the job summary (`scripts/bundle-budget.mjs`, where the budgets and the list of chunks allowed the heavy budget live). Run `pnpm analyze` for any PR that adds a dependency.

### Runtime and network

- No state is persisted to browser storage, and none is needed by default (see Stack).
- Lists use cursor pagination with page sizes of 25 to 100, TanStack Table for grids and TanStack Virtual for long lists and timelines. Never load a full dataset into the browser.
- Use sparse fieldsets (`fields=`) and compact payloads. List rows never fetch full records.
- HTTP caching: ETag and 304 for the session policy, revalidated by the app itself (it keeps the policy and the ETag in memory); every API answer is `private, no-store`, so no browser keeps a copy. Debounce, cancel and dedupe requests. Prefetch the next page and likely routes only on hover or when idle.
- Avoid re-render storms: colocate state, split contexts (session, tenant, policy), and memoize only after profiling.
- Images are SVG or WebP, lazy-loaded, and logos are capped at 50 KB.

### Backend and infrastructure

- Fastify. Containers use multi-stage builds, slim base images and ARM where available, with memory limits tuned from measurements (start at 512 MB per instance and raise it when metrics call for it).
- Phase 1 starts with few moving parts: one API container, Postgres, object storage and the CDN. Jobs run on a Postgres-backed queue and rate limits and cache are in-process. Introduce Redis (shared cache, rate limits, SSE fan-out across instances, BullMQ) as soon as profiling or a second API instance shows a benefit, which can be well before phase 2. Keep queue, cache and rate limiting behind interfaces so the swap is configuration.
- One database, one deployable and one region until metrics require more.
- Local Docker Compose uses profiles: the default profile runs only Postgres and Mailpit. `--profile full` adds MinIO (and Redis once it is needed). This keeps laptop RAM free.

## Scalability

The bundle budgets, code splitting, pagination, virtualization, rendering and asset rules are in Performance Strategy, and the shape of the platform is in Technology Decisions. This section adds what they do not say.

### Frontend performance

- **Search inputs:** debounce them (300 ms) and cancel stale requests. No fetch-all-then-filter-client-side.
- **React Query tuning:** set sensible `staleTime` per data type (reference data like departments: minutes; live data like appointment slots: seconds). Use `placeholderData`/`keepPreviousData` for pagination, prefetch likely next views, and rely on request dedupe. Use optimistic updates where safe.
- **Live data:** no polling loops without backoff. Prefer SSE/WebSocket only for truly live views (queues, bed status), and keep them scoped to a tenant channel. Phase 1 passes changes between instances with Postgres `LISTEN`/`NOTIFY` (`core/live`); Postgres serialises the commits of transactions that notify and refuses a notification when its queue is full, so commit latency of queue writes under load is the signal to move the bus to Redis pub/sub.
- **Do not cache PHI** in service workers, CDN, or persistent browser storage.

### Resilience under load

- API client: timeouts, retry with exponential backoff + jitter for idempotent requests only, and respect `Retry-After` on **429**. Show a friendly "busy, retrying" state.
- Cancel in-flight requests on navigation/unmount (`AbortController`).
- Error boundaries per route and per widget so one failure doesn't blank the app.
- Graceful degradation: if a non-critical widget fails (e.g. dashboard chart), the rest of the page still works.
- Idempotency keys on create/payment mutations to prevent duplicates on retry or double-click.
- Mark submit buttons unavailable while mutations are pending (`SubmitButton` does: `aria-disabled`, which refuses a second press and keeps focus).

### Platform and backend expectations (see Technology Decisions)

- `tenant_id` on every table, enforced with PostgreSQL row-level security; composite indexes starting with `tenant_id`.
- **Per-tenant rate limits and quotas** so one busy hospital cannot degrade others (noisy-neighbor protection).

### Monitoring

- Report Core Web Vitals (LCP, INP, CLS) tagged by tenant and route (no PHI).
- Track API error rate and p95 latency per tenant.
- Lighthouse CI and bundle-size checks on every PR.

## Load testing

k6 scenarios in `loadtests/` (#142). k6 is a single binary, free and open source; locally run it from Docker (`docker run --rm -v <path>/loadtests:/s -e BASE_URL=http://host.docker.internal:3000 grafana/k6 run /s/mixed.js`) or install it. They sign in once per sample account in `setup` (the sign-in route allows 10 attempts a minute per address), then read with the session cookie. Environment: `BASE_URL`, `APP_ORIGIN` (must equal the API's `APP_BASE_URL` for writes), `STAFF_PASSWORD`, `VUS`, `DURATION`, `FLOOD_VUS`, `B_VUS`. The accounts are the ones `db:seed` makes, so run them against a seeded dev or staging database, never against production.

- `loadtests/mixed.js`: staff of two hospitals at a steady pace (a request every 3 to 5 seconds each), a read mix of the patient search (40%), the session (25%), the queue board (20%), the stock list (10%) and an OPD census report (5%).
- `loadtests/noisy-neighbour.js`: hospital A sends requests with no pause while hospital B works normally. Passes when B sees no 429 and the targets below, and A is refused with `Retry-After` and never answered with a 5xx.

### Targets (p95 unless stated, a seeded hospital of 250 patients, one API instance)

| Route                                     | p95       |
| ----------------------------------------- | --------- |
| `POST /patients/search` (also p99 < 800)  | < 300 ms  |
| `GET /session`                            | < 200 ms  |
| `GET /queue/display`                      | < 300 ms  |
| `GET /inventory/stock` (a page of 25)     | < 400 ms  |
| `POST /reports/opd_census` (7 days)       | < 1500 ms |
| Failed or refused requests at normal pace | < 1%      |

These are thresholds in the scripts, so a run exits non-zero when one is missed. They are for staging on the intended instance size; tighten them from the first staging run. Writes (booking, dispensing, invoices) are not in the mix yet.

### First results (2026-11-07)

Dev laptop (2 cores) with k6 in Docker, the API, Postgres and request logging all on the same machine, 60 seconds each, so these show the shape, not capacity:

- Mixed, 8 users: every target met (search p95 95 ms, session 90 ms, queue board 32 ms, stock 68 ms, report 32 ms).
- Noisy neighbour, A with 20 clients: A refused 6,143 times with `Retry-After`, no 5xx, B never refused. B's latency still rose to p95 200 ms (search), 320 ms (queue board) and 257 ms (session) from under 100 ms alone, over the targets for two routes.

### Bottlenecks found

- **A refused request still costs the instance's one event loop.** The per-hospital and per-user limits keep B out of the 429s and the database, but a flood of 150 requests a second still slows B on a shared process. Flood protection belongs also at the edge (load balancer or CDN rate rules) before the instance, and the run must be repeated on staging where k6 does not share the CPU. Proposed as an issue.
- **Limits are per user before they are per hospital.** With `RATE_LIMIT_USER_PER_MINUTE` 240, a flood from a few accounts hits the user limit first, so the hospital limit (1200) is not exercised by these scenarios. A test with many accounts of one hospital needs more seeded users.
- **Per-request logging** (pino at info) is on the hot path in these runs; measure with the production log level.
- Not measured yet: writes, the SSE queue board with many listeners (see Live data), report runs by the worker, and a database of a realistic size (the seed has 250 patients; the search index and the replica need 100,000 or more to say anything).
