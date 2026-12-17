# Sidebar and Connection Settings Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Remove the fixed Web header, place library status and actions in the sidebar, and make connection settings visually consistent.

**Architecture:** Keep existing view routes and search inputs; render the appropriate search input alongside the title. Maintain one library-status poll and wire refresh/scan to sidebar actions. Settings remains an editable connection form with no duplicate progress panel.

**Tech Stack:** Vanilla HTML, CSS, JavaScript; Node test runner; Chromium.

1. Update `web/index.html` and `web/studio.css` for aligned branding, sidebar utilities, responsive title/search layout, and equally sized connection inputs.
2. In `web/app.js`, preserve search shortcuts and profiles, remove the obsolete toolbar and duplicate settings polling, and reuse existing refresh/scan endpoints.
3. Update `server/test/library-progress.test.ts`. Run `npm --prefix server test`, then check desktop/mobile layout and mock refresh/scan in Chrome without touching real settings.
