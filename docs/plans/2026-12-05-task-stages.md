# Task Center Stage Visibility Implementation Plan

**Goal:** Show actual download progress, media cover, serving source and quality, and distinguish organization and scanning.

**Architecture:** Describe workflow state in the existing task API, derived from task snapshots and persisted scrape status instead of presentation guesses. Keep task action routes intact and render three stage badges with skip/failure explanations. Diagnose the reported task read-only.

**Tech Stack:** Fastify, SQLite, vanilla JS and CSS.

1. Extend task API list/detail and verify transient statuses plus skips in isolation.
2. Adjust card rendering and filters to use the returned phases; cover art falls back to the per-title gradient.
3. Verify task fixtures on a narrow and wide browser and run `npm --prefix server test`, `npm --prefix server run typecheck`, and `git diff --check`.
