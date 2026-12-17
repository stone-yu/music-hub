# Client API Implementation Plan

**Goal:** Expose the APPKEY integration surface for MusicHub desktop and mobile clients without changing Web behavior.

**Architecture:** Add lightweight connection and download-options methods; use the existing sources, download and task APIs. Add path-based metadata read and update over JSON bodies, using the same mapped local file resolver, fingerprint and in-place verification as the ID-based route. Never accept client host-file destinations.

**Tech Stack:** Fastify, Node.js, SQLite, FFmpeg.

1. In `server/src/routes/client.ts` and `server/src/routes/auth.ts` implement APPKEY-only connectivity and sanitized download options. Add isolated auth tests for missing, invalid, correct and Cookie-only credentials.
2. Extend `server/src/core/scrape/local-track.ts` and `server/src/routes/local-track.ts`; use the same metadata logic for mapped library path or track ID. Run temporary MP3/FLAC and unsafe-path tests.
3. Preserve the existing `/api/v1/sources` and download APIs. Default unspecified single/batch quality to server settings; test queued task quality and scrape snapshot.
4. Publish interfaces in `API.md` and the API catalog; run `npm --prefix server test`, `npm --prefix server run typecheck`, and `git diff --check`. Use only read-only local preview checks against real data.
