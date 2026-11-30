# cbmonitor2

cbmonitor2 records the metrics of Couchbase Server and Sync Gateway test runs
and shows them in Grafana. Each run is a **snapshot**: its cluster metrics
over the run's time window, plus metadata such as the server version, the
services running and the run's phases. You can browse a snapshot service by
service, drill down to a cluster or a node, and overlay several snapshots to
compare them.

## How it works

```
 test harness ──register, keepalive, phases──▶ config-manager ──metadata──▶ Couchbase Server
                                                     │                      (metadata bucket)
                                       scrape target file per snapshot              │
                                                     ▼                              │
 cluster under test ◀──────── scrape ──────────────▶ Prometheus            │
                                                                  ▲                 │
                                                                PromQL          metadata
                                                                  │                 │
 Grafana + cbmonitor plugin ──PromQL──▶ datasource-gateway ───────┘                 │
          └──────────────────────────────── snapshot metadata ──────────────────────┘
```

1. config-manager collects the cluster's metadata and stores it in Couchbase
   Server. During the run the harness sends keepalives and phase starts and
   ends; when the run ends, config-manager removes the scrape target and
   records the end time. A snapshot whose keepalives stop is taken out of
   service after 5 minutes, and resumes if they start again within 6 hours.
2. The **cbmonitor** Grafana app reads snapshot metadata and queries metrics
   through the **datasource-gateway**, a Prometheus-compatible datasource that
   confines each query to its snapshot's time window and lines up several
   snapshots on a shared time axis for comparison. The gateway is optional:
   without it the plugin queries Prometheus directly, but Compare needs it.

| Component | What it is | Docs |
|---|---|---|
| [`cbmonitor/`](cbmonitor/) | Grafana app plugin (TypeScript frontend, Go backend) | [Plugin API](docs/cbmonitor-api.md) |
| [`config-manager/`](config-manager/) | REST service that registers snapshots, manages scrape targets and stores metadata | [API and configuration](docs/config-manager-api.md) |
| [`datasource-gateway/`](datasource-gateway/) | Prometheus-compatible query gateway in front of Prometheus | [README](datasource-gateway/README.md) |

## In Grafana

The plugin adds these pages:

- **Metrics**: search snapshots and open one. Tabs are grouped by product:
  - Couchbase Server: System, Cluster Manager and KV, plus Index, Query
    Engine, FTS, Eventing, XDCR and Analytics when the cluster runs them;
  - Sync Gateway.

  Each tab drills down to a cluster or a node, and the snapshot's phases
  appear as annotations.
- **Compare**: overlay snapshots on a shared time axis (needs the gateway).
- **User Preferences**: per-user display settings.
- **Configuration** (admins): the Couchbase Server connection, the snapshot
  metadata bucket, the Prometheus datasource and the gateway. The plugin
  creates and updates its datasources and bundled dashboards from these
  settings.

## Installing a release

[Releases](https://github.com/couchbaselabs/cbmonitor2/releases) contain the
plugin as `cbmonitor-<version>.zip`, and config-manager and datasource-gateway
binaries for Linux and macOS on amd64 and arm64.

**Plugin.** It needs Grafana 13.2.0 or later. Unzip it into Grafana's plugin
directory. The plugin is unsigned, and it uses a managed service account to
create its datasources and dashboards, so Grafana needs:

```ini
[plugins]
allow_loading_unsigned_plugins = cbmonitor

[auth]
managed_service_accounts_enabled = true

[feature_toggles]
enable = externalServiceAccounts
```

Without both of the last two settings, the plugin gets no service account
and cannot create anything. After restarting Grafana, enable the app and
fill in its Configuration page.

**config-manager.** It needs a directory shared with Prometheus agent for the scrape
target files, and a Couchbase Server bucket for metadata:

```sh
CM_METADATA_PASSWORD=... config-manager -config config.yaml
```

Start from [configs/config-manager/config.yaml](configs/config-manager/config.yaml).
Settings can also come from `CM_*` environment variables and `section.field=value`
arguments; see the [configuration reference](docs/config-manager-api.md#configuration).
`/health` reports whether the service can do its work.

**datasource-gateway** (optional). Point it at Prometheus and the metadata
bucket, then turn on "Route queries through the gateway" and set its URL on
the plugin's Configuration page:

```sh
datasource-gateway --config config.yaml
```

Start from [configs/datasource-gateway/config.yaml](configs/datasource-gateway/config.yaml);
see the [gateway README](datasource-gateway/README.md) for its settings and metrics.

## Documentation

| Doc | Covers |
|---|---|
| [config-manager-api.md](docs/config-manager-api.md) | config-manager endpoints, snapshot lifecycle, configuration |
| [cbmonitor-api.md](docs/cbmonitor-api.md) | The plugin backend's resource API |
| [adding-dashboard-tabs.md](docs/adding-dashboard-tabs.md) | Adding a tab, per snapshot or built in |
| [scene-builder-pipeline.md](docs/scene-builder-pipeline.md) | How a snapshot's dashboard pages are built |
| [snapshot-loading-and-annotation-sync.md](docs/snapshot-loading-and-annotation-sync.md) | Loading snapshot metadata and syncing phases to annotations |
| [reconciliation-lifecycle.md](docs/reconciliation-lifecycle.md) | How the plugin manages its datasources and dashboards |
| [query-cache-lifecycle.md](docs/query-cache-lifecycle.md) | The frontend's query caches |
| [promql-sql-pipeline.md](docs/promql-sql-pipeline.md) | PromQL to SQL++ translation (experimental Couchbase Server metrics path) |

---

## Development

### Repository layout

```
cbmonitor/            Grafana app plugin
  src/                  frontend (React, Grafana Scenes)
  pkg/                  backend (Go)
config-manager/       config-manager service (Go)
datasource-gateway/   datasource-gateway service (Go)
configs/              default config for both services
deployments/docker/   Dockerfiles and compose files for both services
docs/                 design and API docs
.github/              CI and release workflows, release notes script
```

Each Go component is its own module with its own `go.mod`.

### Prerequisites

- Go, at the version in the modules' `go.mod`
- Node and npm
- [Mage](https://magefile.org), for the plugin backend
- Docker, for the local Grafana and the service images

On macOS, build Go with `CGO_ENABLED=0`. The Makefile already does this.

### Building

```sh
make build            # config-manager and datasource-gateway into bin/
make build-cm         # config-manager only
make build-gateway    # datasource-gateway only, stamped with version and commit
make build-plugin     # plugin frontend and backend into cbmonitor/dist
make help             # every target
```

### Running locally

```sh
make build-plugin-docker   # build the plugin and start Grafana with it on :3000
make reload-plugin         # rebuild and restart Grafana after a change
make build-cm-docker       # config-manager and gateway via deployments/docker/compose.yml
make build-gateway-docker  # gateway on its own
```

For the plugin, copy `cbmonitor/example.env` to `cbmonitor/.env` and set the
Couchbase Server connection and feature toggles; `npm run dev` in `cbmonitor/`
rebuilds the frontend on change.

Run a service binary directly, overriding settings with `section.field=value`:

```sh
./bin/config-manager -config configs/config-manager/config.yaml server.port=8081 logging.level=debug
./bin/datasource-gateway --config configs/datasource-gateway/config.yaml
```

### Testing

```sh
make test             # every test suite
make test-cm          # config-manager
make test-gateway     # datasource-gateway
make test-plugin      # plugin frontend (Jest) and backend (Go)
make lint             # go vet, plugin typecheck and eslint
```

CI runs the same checks on every pull request and push to main
(`.github/workflows/ci.yml`).

`npm run e2e` runs the Playwright tests against a Grafana started with
`npm run server`.

### Updating Go

```sh
make go-version GO=1.27.5
```

This sets the version in every module's `go.mod`. The release workflow and
the Docker builds read it from there.

### Releasing

1. Set `version` in `cbmonitor/package.json` to the release version. The
   release fails if it does not match the tag.
2. Push an annotated tag `vX.Y.Z` on that commit. The release workflow builds
   everything and publishes the release, with notes from
   `.github/scripts/release-notes.sh`. A tag with a suffix, such as
   `v2.1.0-rc1`, is published as a pre-release.
