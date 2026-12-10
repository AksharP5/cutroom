# Cutroom

Cutroom is a local video studio. Projects are ordinary HyperFrames folders. Keep project data on disk, preserve source media, and use the same editing and history operations from the UI and MCP.

- Native agents own their skills, configuration, and sessions. Do not copy their skill libraries or replace their runtimes with a separate model loop.
- Keep the interface original. No proprietary desktop code, branding, mascots, remote accounts, or hosted integrations.
- Follow the [design system](docs/design.md) for UI.
- Change HyperFrames in its [vendored source](docs/hyperframes.md). Preserve third-party licenses, mark every upstream file you edit, and document public-source adaptations in `THIRD_PARTY_NOTICES.md`.
- Validate external input at the owning boundary. Avoid unchecked assertions, duplicate state, and speculative abstractions.
- Keep the README focused on installation and use. Put architecture details in `docs/`.
