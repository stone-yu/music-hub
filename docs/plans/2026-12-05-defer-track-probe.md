# Defer Track Probing Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Open song information without checking the local file; check and read tags only when the user opens the scraper.

**Architecture:** Render the indexed song immediately and retrieve just its upstream path in the background. Run the existing authenticated metadata read on click and preserve its mapping diagnostics. Share in-flight probes by fingerprint after validation and retain the existing bounded cache, without caching absence or relaxing write checks.

**Tech Stack:** Vanilla JavaScript, Fastify, TypeScript, FFmpeg.

- `web/track-info.js`, `web/index.html`: lazy metadata read and loading/retry states, with stale-dialog responses ignored.
- `server/src/core/scrape/local-track.ts`, `server/test/local-track.test.ts`: coalesce successful same-version reads, allow retry after failures, and verify changed files and mappings as before.
- Verify with `npm --prefix server run typecheck`, `npm --prefix server test`, and a browser fixture. No live music writes.
