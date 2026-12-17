# Docker Data and Music Volumes Implementation Plan

**Goal:** Store application state and user media on separate bind mounts and manage Navidrome from the Web UI.

**Architecture:** Docker sets data, config, and music roots; native installs without a music-root override keep their prior layout. Route validation and metadata I/O use the music root. Legacy stored directory settings are translated without moving files. API paths remain relative to the directory root used for file access.

**Tech Stack:** Docker Compose, Fastify, TypeScript, SQLite.

1. Replace the Compose mounts and validate the rendered configuration.
2. Test split roots, configured and legacy media paths, source/database locations, path rejection, and saved-only Navidrome configuration.
3. Update startup and migration guidance and run the complete isolated suite.
