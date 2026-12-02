# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-02

Initial release.

### Added

- LearnHarness `labs` plugin (plugin API v1, LearnHarness 0.7.0+) that provisions practice labs on a local Docker engine.
- Runtimes: Docker Compose, k3d Kubernetes clusters and OrbStack Linux machines.
- Engine auto-detection for OrbStack, Docker Desktop, Colima, Rancher Desktop and Docker on Linux, pinned to a single local unix socket.
- Labs: `compose-healthcheck`, `k8s-expose-service`, `k8s-taints-tolerations`, `nftables-allow-port`, `systemd-failing-unit`.
- Check primitives and a Check button that verifies the learner's fix.
- Selftest (`npm run selftest`) that proves every lab is solvable.
- Safety model: only `ll-<8hex>-*` / `io.lhlabs.*` objects are touched, per-lab kubeconfig, ports bound to `127.0.0.1`, memory and disk budget, one lab at a time, periodic reconcile of orphaned lab objects.

[Unreleased]: https://github.com/neverlless/learnharness-labs/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/neverlless/learnharness-labs/releases/tag/v0.1.0

### Known limitations

- The OrbStack machine labs (`nftables-allow-port`, `systemd-failing-unit`) pass static checks but have not yet been run end-to-end by the selftest.
- Docker Desktop, Colima and Rancher Desktop detection is covered by unit tests only; the selftest has been run on OrbStack and on Docker in CI.

[Unreleased]: https://github.com/neverlless/learnharness-labs/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/neverlless/learnharness-labs/releases/tag/v0.1.0
