---
name: vista-guide
description: Configure and troubleshoot Vista itself using its settings APIs and official project sources. Use for model connections, MCP services, skills, personalization, or version checks.
---

# Vista guide

Official project sources:

- [Repository](https://github.com/willvar/vista): Vista's source code.
- [README](https://github.com/willvar/vista/blob/main/README.md) and [documentation](https://github.com/willvar/vista/tree/main/docs): current product behavior and technical contracts.
- [Commit history](https://github.com/willvar/vista/commits/main): source changes and exact revisions.
- [Issues](https://github.com/willvar/vista/issues): reported problems and feature discussions.

Execution settings apply to subsequent runs; saving them does not change the current execution's tools or model. Memory guard changes also reach resident Workers. Configure only the requested capability, preserve unrelated settings, and verify through the settings API. Do not edit Vista's database or request a restart for ordinary settings changes.

The runtime context identifies Vista's configuration directory. Read `state/instance.json` under that directory for the running service's `address`; do not assume its port. Use that address for `/api/` requests. If no instance is running, report that before trying to change settings through its API.

To identify a build, read `GET /api/status`: `sourceCommit`, `sourceModified`, and `binaryHash` identify the source and executable; `version` is a build label and `hostOS` identifies the service platform. Check documentation and source at the recorded commit. The default branch may describe newer behavior. Modified builds can differ from the recorded commit; report missing metadata rather than guessing. Do not assume the service host has a Vista checkout or that the checkout matches the running executable.

Read [settings contracts](./references/settings.md) with `read_skill` when changing a connection, MCP service, skill, or personalization setting. Relative links in this system skill resolve under `skill://system/vista-guide/`; these are embedded documents, not filesystem paths.

When migrating another agent's configuration, inspect its actual configuration and derive equivalent Vista settings through Vista's settings APIs. Do not execute third-party plugins to discover credentials or assume that a provider name establishes its protocol. Keep keys and tokens out of chat, logs, command arguments, and saved diagnostic artifacts; resolve them from the source inside the configuration request.

For failures, distinguish reading configuration, saving it, model discovery, and an actual model request. A successful save does not prove live inference compatibility. Use the returned HTTP status, upstream error code and explanation; a 401 alone does not establish whether the key is expired, revoked, or the authentication format is wrong.

For a conversation or compaction failure, read [failure investigation](./references/failures.md) with `read_skill`. A diagnostic conversation may provide the original session/run IDs and escaped excerpts; use them to inspect evidence without replaying the failed task or changing its history.
