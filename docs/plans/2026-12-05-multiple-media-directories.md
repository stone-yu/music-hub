# Multiple Media Directories Implementation Plan

**Goal:** Support named post-download targets, multiple library mappings and independent visibility of the Navidrome song path.

**Architecture:** Migrate singular settings on read and keep existing clients working through defaults. Persist the target chosen at submission with the task; map songs by longest matching component prefix and fail closed on a missing file. Song path display is independent from metadata probing.

**Tech Stack:** Fastify, SQLite, Node.js, vanilla JS.

1. Extend configuration, settings and download task persistence; verify defaults and legacy configurations with temporary data.
2. Extend local track mapping and expose upstream song path independently; test nested prefixes, boundaries and an unmapped track.
3. Add directory editors and download selector with the existing neutral controls; verify playback details and batch download flow without submitting real tasks.
4. Run `npm --prefix server test`, `npm --prefix server run typecheck`, `node --check web/app.js`, and `git diff --check`.
