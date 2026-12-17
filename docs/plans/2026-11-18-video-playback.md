# Video Playback Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Play browser-supported video files inside the existing right-side playback panel without changing audio behavior.

**Architecture:** Use one persistent HTML video element for both audio and video; detect actual video tracks via videoWidth after metadata loads. Keep it outside the queue's re-rendered content so opening and updating the queue never destroys playback. Forward byte ranges and response headers through the Navidrome streaming proxy.

**Tech Stack:** Vanilla JavaScript/CSS, HTML media API, Fastify, TypeScript, Node test runner.

---

### Task 1: Persistent media and panel UI
- Modify web/index.html: replace hidden audio with a persistent video inside queue-panel; add queue-content for dynamic markup.
- Modify web/app.js: retain global-audio ID for shared controls; render only queue-content; detect video metadata and reset presentation on stop/switch; auto-open panel for video.
- Modify web/style.css: 16:9 black video viewport, contained picture, hide cover only for video, flexible queue content.
- Verify JavaScript syntax and lifecycle tests (same media node across rerenders, audio/video switching, stop).

### Task 2: Seekable streaming
- Add server/src/core/media-stream.ts: pure MIME mapping and injectable streaming proxy; forward Range/If-Range, 206/416 and byte-range headers; cancel upstream on disconnect.
- Modify server/src/routes/navidrome.ts to use the helper.
- Add server/test/media-stream.test.ts with fake upstream: full audio/video, range success, unsatisfiable ranges and upstream failure.
- Run npm test and npm run typecheck from server.

### Task 3: Review
- Review all changes; run syntax/tests/typecheck.
- Document browser codec limitations and deployment steps. No transcoding or MV lookup.

Source delivery is a GitHub ZIP snapshot (Git clone failed), so no original Git metadata is available and no commits/pushes will be made.
