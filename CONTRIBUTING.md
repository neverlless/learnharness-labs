# Contributing

Thanks for helping. Bug reports and lab ideas go through the issue templates; code and labs go through pull requests.

## Dev setup

Requires Node.js 24. The plugin SDK types in `.sdk/` are committed, so you do not need to generate them.

```
npm ci
npm run typecheck
npm test
npm run build
```

## Writing a lab

A lab is a directory `templates/<id>/` containing `lab.yaml` plus any runtime files (`compose.yaml`, `cloud-init.yaml`). Copy an existing template as a starting point.

Schema rules (see `src/spec/schema.ts`):

- `id`: lowercase letters, digits and `-`, matching the directory name. `version` is an integer >= 1.
- `runtime`: `compose`, `k3d` or `machine`. For `k3d`, `runtimeOptions` may set `servers`, `agents` and `k8sVersion` (format `v1.31.5-k3s1`).
- `footprint`: `memMiB`, `cpus`, `diskMiB`, used for the budget check.
- `images`: every image pinned by digest (`name:tag@sha256:...`).
- `params`: names match `^[A-Za-z_][A-Za-z0-9_]*$`; types are `integer` or `string`, with `min`/`max`/`enum` and a `default`. Free-form string params are rejected, so use `enum`.
- `setup`, `solution`: lists of commands, either `{kubectl: [args]}` or `{in: <target>, argv: [args]}`.
- `health`, `checks`: lists of `{id, check, ...}` with optional `msg` and `retry: {times, intervalS}`.
- `task`, `learnerConnect`, `hints`, optional `compose` / `cloudInit` file references.
- No extra top-level keys.

Check primitives (`src/checks/primitives.ts`):

- `resource_exists`
- `jsonpath_equals`
- `endpoints_nonempty`
- `http_probe` (`from: in-cluster` or `from: host`; host probes are limited to `http://127.0.0.1`)
- `cmd_succeeds`
- `k8s_api_ready`
- `compose_healthy`
- `machine_running`

Every lab must be provably solvable. The selftest provisions it, confirms a check fails, applies the documented solution, confirms all checks pass, and tears down, twice. Before opening a PR you must run, for every lab you added or changed:

```
npm run build
npm run selftest -- --engine auto <id>
```

This creates real containers, clusters or machines, so run it on a machine where that is fine, and not while LearnHarness is running with this plugin (reconcile would remove the other's labs). Machine labs are skipped unless the engine is OrbStack with LAN exposure off. Include the selftest result in the PR.

## Commits

Short imperative subject line (for example `Add k8s-configmap-mount lab`), body explaining why when it is not obvious. One logical change per commit.
