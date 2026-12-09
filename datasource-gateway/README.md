# datasource-gateway

A standalone, Prometheus-compatible query gateway for cbmonitor2. It is the
single datasource the Grafana frontend talks to for panel time-series: the
frontend always speaks PromQL, and the gateway hides where the data actually
lives.

Per query it routes by snapshot:

- **Prometheus-backed snapshots** — pass the PromQL straight through to the
  upstream Prometheus/Mimir (zero-copy streaming).
- **Couchbase-backed snapshots** — translate the PromQL to SQL++ and execute it
  against Couchbase (rate/irate/increase computed in Go; no Couchbase UDFs).
- **Overlap comparison** (`job=~"a|b"`) — fetch each snapshot over its own
  window and shift timestamps to a shared `t=0` axis so they can be overlaid.
  A snapshot named twice (`job=~"a|a"`) is fetched once, on the same axis.

Because the interface is a strict superset of the Prometheus HTTP API, a
deployment that doesn't need Couchbase or overlap can simply point its Grafana
Prometheus datasource straight at Prometheus and skip the gateway entirely.

## Snapshot routing

A snapshot's metadata document decides how its queries are served:

| Field | Meaning |
|---|---|
| `ts_start` | Start of the snapshot's window. Required for any snapshot-aware behaviour. |
| `ts_end` | End of the window. The sentinel `"now"` (or an absent value) marks a still-running snapshot, whose window ends at the current time and is re-resolved rather than cached. |
| `store` | `"couchbase"` routes the snapshot's queries through the SQL++ path; anything else, including an absent field, serves it from the upstream Prometheus. |

**The Couchbase path is currently dormant.** Nothing in this repo writes
`store`, so every snapshot is served from Prometheus/Mimir today. The
translation layer (`internal/cbeval`, `internal/querybuilder`) is maintained and
tested but unexercised in production; enabling it means writing
`store: "couchbase"` when a snapshot's samples are archived to Couchbase.

A request's own time range is honoured wherever it overlaps the snapshot, so a
phase selection or a drag-zoom keeps the resolution the client asked for. Only a
range that misses the snapshot entirely — a stale or dashboard-global time
picker — is replaced by the full window.

## API surface

| Endpoint | Behavior |
|---|---|
| `/api/v1/query_range` | Routed per snapshot: the request's range is confined to the snapshot's window; Couchbase-backed snapshots evaluated via SQL++; multi-snapshot matchers fan out and merge on the `t=0` axis. |
| `/api/v1/query` | Same routing. The evaluation instant is kept when it falls inside the snapshot, else clamped to the snapshot's end; multi-snapshot matchers fan out as one instant evaluation per snapshot at that snapshot's window end, keeping absolute time (instance discovery reads labels, not timestamps). If no snapshot in a comparison can be evaluated, the response is a Prometheus error envelope naming each snapshot's reason rather than a passthrough. |
| `/api/v1/labels`, `/api/v1/series`, `/api/v1/label/{name}/values` | Passthrough, with `start`/`end` rewritten to the snapshot window when the `match[]` selectors identify a single snapshot. |
| everything else under `/api/v1/` | Streaming passthrough to the upstream. |

A snapshot that can't contribute to an overlap comparison (no parseable window,
or a failing upstream) drops out of the result rather than failing the whole
query, and the reason is reported in the response's `warnings` so the panel
shows it.

Requests to the upstream, passthrough and overlap legs alike, share a
concurrency limit (`prometheus.max_concurrent_requests`). A 429 or 503 from
the upstream is retried up to three times with jittered backoff (honouring
`Retry-After`, at most 2 s per wait) as long as the request's deadline allows;
one that still fails is logged at warn with its endpoint, status, attempts and
duration, never the query text.

Known limitation: label/series endpoints are not served from Couchbase. For a
Couchbase-backed snapshot they return whatever the upstream holds (typically
nothing). This only affects Grafana Explore's metric browser against
Couchbase-backed snapshots; panel queries are unaffected.

## Origin

This service originates from the **[SyncedApp](https://github.com/m-tarhon/SyncedApp)**
repo — the original `proxyprometheus` reverse proxy that time-pads snapshots for
overlap comparison. `datasource-gateway` generalises that proxy into the unified
gateway described above.

## Why a separate sidecar

The gateway has no dependency on the Grafana plugin backend and keeps running across Grafana restarts.

## Build & run

```sh
# Binary (from the repo root)
make build-gateway
./bin/datasource-gateway --config configs/datasource-gateway/config.yaml

# Docker (standalone compose project)
docker compose -f deployments/docker/compose.datasource-gateway.yml up --build -d

# Or as part of the main stack (runs config-manager + datasource-gateway)
docker compose -f deployments/docker/compose.yml up --build -d
```

`/healthz` returns `200 {"status":"ok"}` once it's up.

The Docker build has no `.git` in its context, so pass the commit for
`datasource_gateway_build_info`:
`docker build --build-arg GIT_COMMIT=$(git rev-parse --short HEAD) ...`.
Without it the revision reads `unknown`.

## Monitoring

`/metrics` serves Prometheus metrics on the gateway's own port, alongside the
Go runtime and process collectors. No label carries a snapshot ID or query
text.

| Metric | Labels | Meaning |
|---|---|---|
| `datasource_gateway_http_requests_total` | `route`, `code` | Requests. `route` is `query_range`, `query`, `labels`, `series`, `label_values`, `passthrough` or `healthz`. `code` 499 is a request whose client went away before it was answered. |
| `datasource_gateway_http_request_duration_seconds` | `route` | Request latency, up to 120 s for the Couchbase Server path. |
| `datasource_gateway_route_decisions_total` | `store`, `reason` | How each query was routed. `lookup_failed` means the metadata read failed and the query ran without the snapshot's window, so the panel can show data outside it. `not_found` is a job that is not a snapshot; `live` is a running snapshot, looked up on every request; `cache_hit` and `resolved` are finished snapshots. |
| `datasource_gateway_metadata_lookup_duration_seconds` | `result` | Metadata reads (`ok`, `not_found`, `error`). Concurrent requests for one snapshot share a read. |
| `datasource_gateway_upstream_requests_total` | `backend`, `result` | Requests to `mimir` and `couchbase` by `ok`, `4xx`, `429`, `5xx` (the backend's HTTP status), `error` (no usable response; for Mimir the proxy answers 502) or `canceled` (the client went away first). Each retry is counted. |
| `datasource_gateway_upstream_request_duration_seconds` | `backend` | Backend latency. |
| `datasource_gateway_upstream_retries_total` | `backend` | Mimir requests sent again after a 429 or 503. |
| `datasource_gateway_upstream_in_flight`, `_upstream_waiting` | `backend` | Mimir requests holding a concurrency slot, and those waiting for one. Waiting requests mean `prometheus.max_concurrent_requests` is the limit. |
| `datasource_gateway_router_cache_entries` | | Finished snapshots' routes held in the cache. |
| `datasource_gateway_couchbase_ready` | | 1 once both buckets answer. |
| `datasource_gateway_build_info` | `version`, `revision` | 1 for the running build. |
| `datasource_gateway_overlap_requests_total`, `_overlap_snapshots`, `_overlap_leg_failures_total`, `_overlap_truncated_total` | | Comparisons, their size, snapshots dropped from them, and those cut past six. |
| `datasource_gateway_window_clamped_total` | `kind` | Requests whose `range` or `instant` time was moved into the snapshot's window. |
| `datasource_gateway_step_floored_total` | | Range queries whose step was raised to stay within 11,000 points per series. |

A Couchbase Server query that would return more than 200,000 rows fails with
an error asking to narrow it, rather than being read whole into memory.

## Configuration

Settings are layered, each level overriding the one before it: built-in
defaults, then the config file, then `DSG_*` environment variables, then
`section.field=value` command-line arguments.

Defaults live in [`configs/datasource-gateway/config.yaml`](../configs/datasource-gateway/config.yaml).

```sh
# Environment (how the container is configured — secrets stay out of argv)
DSG_PROMETHEUS_URL=http://mimir:9009/prometheus ./bin/datasource-gateway --config config.yaml

# Command line, for ad-hoc overrides
./bin/datasource-gateway --config config.yaml server.port=8090 logging.level=debug
```

Prefer the environment for `couchbase.password`: an argument would be visible to
anyone who can run `ps` or `docker inspect`.

| Setting | Env var | Default | Notes |
|---|---|---|---|
| `server.port` | `DSG_SERVER_PORT` | `8090` | Deliberately off the Prometheus (9090) / Mimir (9009) defaults so it can share a host. |
| `server.host` | `DSG_SERVER_HOST` | `0.0.0.0` | |
| `logging.level` | `DSG_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `prometheus.url` | `DSG_PROMETHEUS_URL` | `http://localhost:9009/prometheus` | Upstream Prometheus-compatible store for the passthrough path. |
| `prometheus.max_concurrent_requests` | `DSG_PROMETHEUS_MAX_CONCURRENT_REQUESTS` | `64` | Requests in flight to the upstream at once; the rest wait. The default stays below Mimir's default per-tenant queue of 100, so a compare page's burst of panel queries cannot fill it. `0` for no limit. |
| `couchbase.enabled` | `DSG_COUCHBASE_ENABLED` | `true` | `false` serves the Prometheus path only. |
| `couchbase.host` | `DSG_COUCHBASE_HOST` | `localhost` | |
| `couchbase.username` | `DSG_COUCHBASE_USERNAME` | `Administrator` | |
| `couchbase.password` | `DSG_COUCHBASE_PASSWORD` | `password` | |
| `couchbase.metadata_bucket` | `DSG_COUCHBASE_METADATA_BUCKET` | `metadata` | Snapshot metadata for routing and time windows. |
| `couchbase.metadata_scope` | `DSG_COUCHBASE_METADATA_SCOPE` | `_default` | |
| `couchbase.metadata_collection` | `DSG_COUCHBASE_METADATA_COLLECTION` | `_default` | |
| `couchbase.metrics_bucket` | `DSG_COUCHBASE_METRICS_BUCKET` | `cbmonitor` | Metrics keyspace for the SQL++ path. |
| `couchbase.metrics_scope` | `DSG_COUCHBASE_METRICS_SCOPE` | `_default` | |
| `couchbase.metrics_collection` | `DSG_COUCHBASE_METRICS_COLLECTION` | `_default` | |

For example:

```sh
DSG_PROMETHEUS_URL=https://localhost/prometheus \
DSG_COUCHBASE_ENABLED=false \
docker compose -f deployments/docker/compose.datasource-gateway.yml up --build -d
```
