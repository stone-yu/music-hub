# Harmony Candidate Transport Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Let Harmony search official track candidates and independently select lyrics or a prepared cover without accepting client image URLs on the server.

**Architecture:** Keep the existing v2.0.2 search and lyric wire formats and existing Web preparation route. Issue a separate, single-use, expiring image receipt only for provider results with allowlisted artwork; the APPKEY-only cover endpoint exchanges it for a JPEG from the same bounded image preparation used by Web. The Dart client parses typed candidates, constrains display artwork to known HTTPS CDNs, and never forwards an APPKEY to CDN hosts.

**Tech Stack:** Fastify, TypeScript, Node test runner, Sharp, Dart, Flutter test.

---

1. In `server/test/track-candidates.test.ts`, assert that search returns `coverCandidateId` only for allowlisted provider images, with no fetch until POST, that URL fields are rejected, old lyrics remain independent, and exact receipts are one-shot. Run `cd server && pnpm exec tsx --test test/track-candidates.test.ts test/track-artwork.test.ts`; the new cover assertions should initially fail.
2. In `server/src/core/search/candidates.ts`, add `prepareArtworkUrl(candidateId)` to consume the image-only receipt, leaving `candidateId` and the lyric receipt pool unchanged. Update `server/src/routes/search.ts` to require APPKEY and exactly `{candidateId}` on the additive cover route, and to return `204` for unavailable receipts. Extract the existing image preparation in `server/src/routes/track-artwork.ts` without changing the Web response. Re-run candidate/artwork tests and `pnpm run typecheck` from `server`.
3. In the Harmony checkout, add mock transport tests at `test/services/music_hub_candidate_client_test.dart` for v2.0.2 JSON parsing, authenticated binary retrieval, URI filtering, and validation. Add the typed parser and private request implementations in `lib/services/music_hub_client_candidates.dart`, called from targeted public methods in `lib/services/music_hub_client.dart`. Run `flutter test --no-pub test/services/music_hub_candidate_client_test.dart test/services/music_hub_client_test.dart` in that checkout.
4. Review diffs and error handling. Do not deploy or commit.
