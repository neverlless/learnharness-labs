# learnharness-labs

[![ci](https://github.com/neverlless/learnharness-labs/actions/workflows/ci.yml/badge.svg)](https://github.com/neverlless/learnharness-labs/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![LearnHarness plugin API v1](https://img.shields.io/badge/LearnHarness%20plugin%20API-v1-informational.svg)](https://github.com/amosblomqvist/learnharness)

Hands-on infrastructure practice labs for [LearnHarness](https://github.com/amosblomqvist/learnharness), run on your local Docker engine.

<!-- TODO: docs/demo.gif -->

## Why

Reading about Kubernetes taints or nftables is not the same as fixing a broken cluster. This plugin lets the LearnHarness tutor pose a problem, builds a deliberately broken environment on your machine, lets you fix it in your own terminal, and verifies the result with a Check button. Every lab is provably solvable: CI applies the documented solution and confirms all checks pass.

## Quick start

Requirements:

- LearnHarness 0.7.0 or newer
- A local Docker engine (see below)
- [`k3d`](https://k3d.io) and `kubectl` for the Kubernetes labs (`brew install k3d kubectl`)

Install from a release:

1. Download `labs-<version>.zip` from the [Releases](https://github.com/neverlless/learnharness-labs/releases) page.
2. Unzip it into `<plugins-directory>/labs/`, so that the files end up in `<plugins-directory>/labs/dist/`.
3. Enable the plugin in LearnHarness.

Or build from source (Node.js 24):

```
npm ci && npm run build
```

Copy the resulting `dist/` to `<plugins-directory>/labs/dist/` (or clone this repo to `<plugins-directory>/labs/` and build there), then enable the plugin in LearnHarness.

## Supported engines

| Engine | Compose and k3d labs | Machine labs |
| --- | --- | --- |
| [OrbStack](https://orbstack.dev) | yes | yes |
| [Docker Desktop](https://www.docker.com/products/docker-desktop/) | yes | no |
| [Colima](https://github.com/abiosoft/colima) | yes | no |
| [Rancher Desktop](https://rancherdesktop.io) | yes | no |
| Docker on Linux | yes | no |

Machine labs (nftables, systemd) are OrbStack-only.

## Labs

| id | runtime | task |
| --- | --- | --- |
| `compose-healthcheck` | Docker Compose | Fix a failing container healthcheck |
| `k8s-expose-service` | k3d | Expose a Deployment via a Service |
| `k8s-taints-tolerations` | k3d | Schedule a workload onto tainted nodes |
| `nftables-allow-port` | OrbStack machine | Open a port in an nftables firewall |
| `systemd-failing-unit` | OrbStack machine | Repair a failing systemd service |

## Safety: read this first

This plugin **runs Docker containers, k3d (Kubernetes) clusters and, on OrbStack, Linux machines on your computer.**

- It touches only objects it created: names `ll-<8hex>-*` and labels `io.lhlabs.*`. Cleanup never uses unfiltered prune/stop/delete.
- It never uses or modifies your default kubeconfig. Each k3d cluster gets its own per-lab `KUBECONFIG`, and the ambient `KUBECONFIG` is ignored.
- Docker is pinned to one local engine socket (`docker -H unix://...` on every call). It is auto-detected from the well-known sockets of OrbStack, Docker Desktop, Colima, Rancher Desktop and Docker on Linux, or chosen in the plugin settings (engine, optional `unix://` socket path). Ambient `DOCKER_HOST`/`DOCKER_CONTEXT` are ignored, and remote endpoints (`tcp://`, `ssh://`) are refused.
- Residual risk: the plugin only checks that the endpoint is a unix socket and identifies the engine via `docker info`. A unix socket that forwards to a remote daemon (`ssh -L`, a proxy) or a `/var/run/docker.sock` symlinked to such a socket would be accepted. Set `dockerSocket` only to a local engine's socket.
- Published ports are bound to `127.0.0.1` only.
- Machine labs (nftables, systemd) need OrbStack and are refused on other engines, and while OrbStack exposes machine ports to your LAN. Turn that off with:

```
orb config set machines.expose_ports_to_lan false
```

One lab runs at a time, within a memory and free-disk budget (adjustable in the plugin settings).

Reconcile (at startup and every 5 minutes) removes any `ll-` lab object that is not in this LearnHarness profile's lab ledger. Run only one LearnHarness profile with this plugin at a time, and do not run the selftest while the app is running: each would remove the other's labs.

## How it works

1. The tutor poses a lab problem.
2. The plugin provisions the environment from a lab template (compose project, k3d cluster or OrbStack machine).
3. You work on it in your own terminal, using the connection commands the lab gives you.
4. Checks verify your fix.
5. The tutor concludes the session.
6. The plugin tears the lab down.

## Authoring labs

A lab is a directory under `templates/<id>/` with a `lab.yaml` plus runtime files. See [CONTRIBUTING.md](CONTRIBUTING.md) for the schema, the available checks and the mandatory selftest.

## FAQ / Troubleshooting

**The Kubernetes labs say k3d is missing.** Install it: `brew install k3d kubectl`. On Linux see [k3d.io](https://k3d.io).

**A machine lab is refused because of LAN exposure.** OrbStack exposes machine ports to your LAN by default. Run `orb config set machines.expose_ports_to_lan false` and retry.

**A lab is refused because of the budget.** Only one lab runs at a time, within a memory and free-disk budget. Tear down the running lab, free disk space, or raise the limits in the plugin settings.

**Machine labs are refused on my engine.** They need OrbStack. Compose and k3d labs work on every supported engine.

## Roadmap

- Teacher-mode demo labs
- Embedded terminal
- VM labs via Lima

## License

AGPL-3.0-only. See [LICENSE](LICENSE).

Plugin SDK types in `.sdk/` are generated from LearnHarness v0.7.0 (commit 0292b85bcce080cc685f85d174a8cb2cc553a0ad) via `scripts/build-plugin-types.mjs`.
