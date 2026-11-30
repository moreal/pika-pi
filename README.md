# Pika Pi

Pika Pi runs agent workflows for software projects. Central manages projects,
issues, discussions, and review jobs. Devices claim jobs from Central and run
their assigned Pi profiles in a sandbox.

## Build from the repository root

```sh
nix build .#central .#device .#pika-pi --no-link
```

The Central package includes the browser workspace. The Device package provides
the worker daemon, and `pika-pi` provides the command-line interface.

## Run and deploy

- [Central setup, browser workspace, and API](central/README.md)
- [Device enrollment and runner configuration](device/README.md)
- [NixOS deployment](nix/README.md)
- [Interactive CLI and session resume](pi-runtime/README.md#로컬-대화형-cli)
- [Model metrics and Grafana](observability/README.md)
- [Local service and issue implementation workflow](service/README.md)

Application code lives in `central/`, `device/`, `cli/`, `web/`, and
`service/`. The runtime and supporting components live in `pi-runtime/`,
`queue/`, `domain/`, `sandbox/`, and `hatchet/`. NixOS modules and Pi profiles
live in `nix/`, alongside the root `flake.nix` entry point.
