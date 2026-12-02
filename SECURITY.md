# Security policy

## Threat model

The plugin runs Docker containers, k3d clusters and, on OrbStack, Linux machines on the user's computer. It is designed so that it cannot touch anything it did not create:

- Only objects named `ll-<8hex>-*` or labelled `io.lhlabs.*` are managed; cleanup never uses unfiltered prune/stop/delete.
- The user's default kubeconfig is never used or modified; each cluster gets its own per-lab `KUBECONFIG`, and the ambient one is ignored.
- Docker is pinned to one local unix socket on every call; ambient `DOCKER_HOST`/`DOCKER_CONTEXT` are ignored and `tcp://` / `ssh://` endpoints are refused.
- Published ports are bound to `127.0.0.1` only; machine labs are refused while OrbStack exposes machine ports to the LAN.
- Lab templates are validated at load (digest-pinned images, no free-form string params, no cluster-redirecting kubectl args).
- Lab observations are passed to the tutor as untrusted data.

Known residual risk: a unix socket that forwards to a remote daemon (`ssh -L`, a proxy), or a symlink to one, is accepted. Set `dockerSocket` only to a local engine's socket.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub private vulnerability reporting: on the repository, go to Security, then "Report a vulnerability" (Security Advisories). Include the affected version, steps to reproduce and the impact.

Reports in scope include escaping the `ll-` / `io.lhlabs.*` boundary, touching the user's kubeconfig or non-lab Docker objects, reaching a remote Docker daemon, or exposing lab ports beyond localhost.

Only the latest release is supported.
