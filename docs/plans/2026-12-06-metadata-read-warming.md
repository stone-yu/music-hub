# MusicHub Metadata Read and Warming Implementation Plan

**Goal:** Reduce waiting for file-tag inspection without treating Navidrome playback lyrics as proof of an embedded file tag.

**Architecture:** Keep the existing fingerprint-verified, durable SQLite index shared by the Web and APPKEY paths. Prewarm it from trusted Navidrome library snapshots at low priority and bounded concurrency. Diagnose tag extraction failures independently from cache misses and expose source provenance; importing playback lyrics into the draft remains explicit.

**Verification:** Use isolated MP3/FLAC fixtures and backend tests for extraction, cache invalidation, priority and startup lifecycle. Use a Harmony widget fixture for distinct original tags and explicit import with no automatic PATCH. Run the full test suites without production reads/writes, commits or deployment.
