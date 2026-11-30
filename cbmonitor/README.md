# cbmonitor plugin

The Grafana app plugin of cbmonitor2: a React and Grafana Scenes frontend in
`src/`, and a Go backend in `pkg/`. Installing a release, building, testing
and releasing are covered in the [top-level README](../README.md).

## Working on the plugin

Copy `example.env` to `.env` and set the Couchbase Server connection,
Prometheus URL and feature toggles. Then, from the repository root:

```sh
make build-plugin-docker   # build frontend and backend, start Grafana on :3000
make reload-plugin         # rebuild both and restart Grafana after a change
```

`npm run dev` in this directory rebuilds the frontend on change.

| Command | Does |
|---|---|
| `npm run typecheck` | TypeScript check |
| `npm run lint` | eslint |
| `npm run test:ci` | Jest unit tests |
| `go test ./pkg/...` | backend tests (`./...` would also pick up `node_modules`) |
| `npm run e2e` | Playwright tests against `npm run server` |

## Layout

- `src/plugin.json`: plugin metadata, pages, and the service account's
  `iam.permissions`.
- `src/config/`: products, services and the panels on each tab; see
  [adding-dashboard-tabs.md](../docs/adding-dashboard-tabs.md).
- `src/README.md`: the description Grafana shows on the plugin's page.
- `provisioning/`: datasources and app settings for the local Grafana, filled
  from `.env`.
- `.config/`: create-plugin scaffolding (webpack, jest, eslint, Docker). Don't
  edit it by hand; it is rewritten when the scaffolding is updated.
