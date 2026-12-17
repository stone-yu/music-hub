# Batch Download Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add checkbox selection and select-all-missing batch downloads to hot-chart songs and hot-playlist details.

**Architecture:** Reuse POST /api/v1/download/batch and existing quality picker and task list. Each list gets an isolated download selection controller; creation selections remain separate. Await library matching before enabling downloads and refresh eligibility on matching completion. Submit snapshots in chunks of at most 200; remove only acknowledged successes from the selection, preserving rejected/unsubmitted items. Never automatically retry a request with unknown server outcome.

**Tech Stack:** Vanilla JavaScript/CSS, Fastify batch route, Node test runner, browser automation.

---

### Task 1: Batch selection and submission tests
- Add server/test/batch-download.test.ts using Node VM to exercise pure browser controller functions extracted from web/app.js.
- Cover skip matched songs, deduplication, selection isolation, cancel quality, batches of 200, partial rejection and failed requests.
- Run `npx tsx --test test/batch-download.test.ts` from server before implementation and verify failure.

### Task 2: Shared batch download controls
- Modify web/app.js to add per-container state and batch toolbar with toggle, select-all-missing, clear and download-selected actions.
- Add batch checkboxes only to loadRankSongs/renderGroup opt-in and renderPlaylistDetail.
- In batch mode, card clicks toggle downloads rather than creation; existing creation selection is preserved.
- Disable unavailable songs, show matching status/count, reuse quality picker once for the full snapshot, and disable repeated submission.
- Update task indicator after accepted items; retain rejected/failed selections and report counts.
- Modify web/style.css with scoped, wrapping controls consistent with existing visual theme and accessible checkbox labels.

### Task 3: Verification
- Run `node --check ../web/app.js`, `npm test`, `npm run typecheck`, `npm run build` from server.
- Use isolated browser fixtures to verify both entry points, matching states, selection behavior, quality cancel, request payloads, progress and mobile wrapping. Mock downloads so no real user files are downloaded.
- Review final diff. Existing local server serves frontend changes after refresh. Do not modify or stage local configuration, credentials or runtime data; do not push without a new request.
