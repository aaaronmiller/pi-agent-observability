# Dependencies

Each dependency with its licence, the exact version the lock file resolves, and the date the licence was read. No dependency is added without a row here (stack constitution, principle X).

| Package | Used by | Licence | Version | Licence read | How read |
|---|---|---|---|---|---|
| `@types/bun` | `apps/observability/package.json` | MIT | 1.3.14 | 2026-11-27 | package manifest of the same version in the local package cache |
| `@earendil-works/pi-coding-agent` | `extension/package.json` | MIT | 0.78.0 | 2026-11-27 | package manifest of a later version (0.84.4) in the local package cache; version 0.78.0 itself was not installed, so re-read when it is installed |
| `typebox` | `extension/package.json` | MIT | 1.1.39 | 2026-11-27 | package manifest of a later version (1.3.7) in the local package cache; version 1.1.39 itself was not installed, so re-read when it is installed |

Nothing is installed in this tree: both lock files were left as they were, so their workspace section still shows the old specs until the next install run rewrites them.
