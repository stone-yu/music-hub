# Expanded Player and Tag Workspace Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make playback and tag editing usable as separate expanded views and expose metadata field capabilities to clients.

**Architecture:** The player reuses its current media element. The responsive tag workspace edits one fingerprinted file in a draft, with explicit per-field apply and save. Local metadata uses bounded, verified index entries and atomic write preservation.

**Tech Stack:** Fastify, TypeScript, SQLite, FFmpeg, vanilla JavaScript and CSS.

1. Implement and verify the player against WAV/MP4 and timed lyrics fixtures.
2. Implement tag workspace entry points, candidate comparison, individual/all actions, and LRC offset controls.
3. Add capability discovery, cover routes, index invalidation tests, and API docs.
4. Run full server tests and browser desktop/mobile fixtures, without writing real tracks or deploying.
