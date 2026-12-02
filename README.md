# labs

A LearnHarness community plugin that provisions hands-on infrastructure labs on your local Docker engine for practice sessions. The tutor poses a problem, the plugin builds a broken environment, you fix it in your own terminal, and a Check button verifies the result.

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

## Requirements

- LearnHarness 0.7.0 or newer
- A local Docker engine: [OrbStack](https://orbstack.dev), [Docker Desktop](https://www.docker.com/products/docker-desktop/), [Colima](https://github.com/abiosoft/colima), [Rancher Desktop](https://rancherdesktop.io) or Docker on Linux. OrbStack additionally enables the Linux-machine labs.
- [`k3d`](https://k3d.io) and `kubectl` for the Kubernetes labs (`brew install k3d kubectl`)
- Node.js 24 to build from source

## Install

```
npm ci && npm run build
```

Copy the resulting `dist/` to `<learning data>/plugins/labs/dist/` (or clone this repo to `<learning data>/plugins/labs/` and build there), then enable the plugin in LearnHarness.

## Labs

| id | runtime | task |
| --- | --- | --- |
| `compose-healthcheck` | Docker Compose | Fix a failing container healthcheck |
| `k8s-expose-service` | k3d | Expose a Deployment via a Service |
| `k8s-taints-tolerations` | k3d | Schedule a workload onto tainted nodes |
| `nftables-allow-port` | OrbStack machine | Open a port in an nftables firewall |
| `systemd-failing-unit` | OrbStack machine | Repair a failing systemd service |

## Writing a lab

A lab is a directory under `templates/<id>/` with a `lab.yaml` (runtime, digest-pinned images, params, setup, health, checks, solution) plus any runtime files (`compose.yaml`, `cloud-init.yaml`). Look at the existing templates as examples. Every lab must be provably solvable. The selftest provisions it, confirms a check fails, applies the documented solution, confirms all checks pass, and tears down, twice:

```
npm run build
npm run selftest -- <id>                    # auto-detected engine
npm run selftest -- --engine colima <id>    # or a specific one
```

This creates real containers, clusters or machines, so run it on a machine where that is fine. Machine labs are skipped unless the engine is OrbStack with LAN exposure off. CI runs `node scripts/selftest.mjs --engine docker --all` on a plain Docker host with k3d (machine labs are skipped there).

## License

AGPL-3.0-only. See `LICENSE`.

Plugin SDK types in `.sdk/` are generated from LearnHarness v0.7.0 (commit 0292b85bcce080cc685f85d174a8cb2cc553a0ad) via `scripts/build-plugin-types.mjs`.
