# Local Library Scraping Implementation Plan

**Goal:** Configure Navidrome, downloads and both scraping workflows in Web, with local single-song metadata and writeback.

**Architecture:** Two Docker mounts keep configuration and data separate. Resolve configured child paths under the data root; map only a known Navidrome song path, never accept a client-supplied file path for single-song operations. Cache file metadata on demand by file stat fingerprint rather than scanning unrelated data. Stage edits in the media file's directory before replacing the original, and preserve the file's path and format.

**Tech Stack:** Fastify, Node.js, ffmpeg/ffprobe, vanilla JS.

**Decision:** Do not index the entire data mount. The server already knows the track ID; ask Navidrome for its path, validate it against the configured mapping, and use a bounded in-memory cache keyed by the local file identity and timestamps. This avoids startup I/O and avoids scanning the downloads, database, and source scripts. A persistent index only becomes useful if a later feature needs tag search across files absent from Navidrome. Profile cold probe latency and repeated reads separately before adding one.

**Failure handling:** Missing mapping remains read-only with a Navidrome summary in the song sheet. If a write is unsupported, unsafe, or loses the freshness check, reject it without replacing the source. Legacy data stays in place; preserve the parent data mount during Docker upgrades.

1. Config and deployment: inspect `server/src/core/config.ts`, settings routes, Docker startup, database and cache paths. Add persisted directory settings, safe resolution and runtime download/organize gates. Test blank directories and confinement without touching the actual library.
2. Connections: expose only non-secret Navidrome fields and password presence; add a connection test and save path; restart/reload the library cache when saved credentials change. Validate using a local mock endpoint.
3. Single-track service: add metadata read and explicit writeback by song ID through a configured prefix mapping. Test read/write against temporary audio fixtures and confirm no change on failed or concurrent updates.
4. Web: move the directory forms, remove the AI playlist section, reuse existing settings cards, and add a bottom sheet driven by the active queue item. Verify using existing local preview with mock requests for mutating actions.
5. Document upgrades and run `npm --prefix server test`, `npm --prefix server run typecheck`, `node --check web/app.js`, and `git diff --check`.
