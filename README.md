# TagHaven

English | [简体中文](README.zh-CN.md)

**A local media manager that stores tags and notes in one human-readable, editable JSON file per media file.**

TagHaven helps you organize personal collections of images, videos, and audio. Combine tags, keywords, and folder filters to find files. Each project keeps its own originals and metadata on your computer. No account or cloud service is required.

**JSON is the source of truth for metadata. SQLite holds a rebuildable search index.** You can inspect and edit tags and notes in a text editor, or write scripts to process, export, and migrate metadata in bulk. Neither workflow requires running TagHaven or connecting to a database.

> **TagHaven is a prototype.** Features, the interface, and data formats may change. Back up the entire project folder before working with important media.

## Features

- **Organize files with tags.** Add or remove tags in bulk, manage preset tags, and group tags for quick access.
- **Find files.** Filter by tag, filename keyword, or folder, or browse files that have no tags yet.
- **Preview files and add notes.** Preview supported text and image files, save notes for each file, and generate thumbnails for images and videos.
- **Maintain your projects.** Scan for files to add, reconnect originals after moving them, and rebuild the search index when needed.
- **Choose your interface language.** Select Simplified Chinese or English in Settings, or follow your system language.

## Project layout

Each project lives in its own directory. This example shows the main entries, with `media/` as a user-created subfolder.

```text
media-library/
├── config/
│   ├── manifest.json           # Project manifest, tag presets, and tag groups
│   ├── index.db                # Rebuildable SQLite search index
│   ├── thumbnails/             # Thumbnail cache
│   └── recovery/               # Recovery records for interrupted writes
├── files/                      # Original media files
│   └── media/
│       ├── cover.jpg
│       ├── clip.mp4
│       └── track.mp3
└── data/                       # One metadata document per original
    └── media/
        ├── cover.jpg.json
        ├── clip.mp4.json
        └── track.mp3.json
```

The `data/` directory mirrors the folder structure of `files/`, where the originals live. By default, each metadata file takes the full original filename, including its extension, and appends `.json`. The [metadata specification](docs/设计/元数据模型.md) (in Chinese) covers long names, reserved names, and directory conflicts.

Each document is indented UTF-8 JSON. The `relativePath` field points to the original, and `fileId` is a UUID that stays stable across renames and moves. The `tags` array contains tag names directly, and the optional `note` field contains plain text. Reading tags requires no ID lookups or access to a preset list.

## Editing metadata offline

**Close the project and back it up before editing JSON by hand or running a batch script.** When changing tags and notes, preserve the document structure, identifiers, and paths. TagHaven validates the JSON when you reopen the project. If the index is out of sync, rebuild it before searching or making further changes.

Copy the entire project folder to back up or move the originals, project settings, and metadata together. Rebuilding the index cannot restore missing originals.

**Permanent deletion removes the original file and bypasses the trash.** Check your selection carefully before confirming.

## Current limitations

- Keyword searches match filenames, folders, and titles.
- Built-in previews support plain text and common bitmap formats, with limits on preview size. Thumbnails are available for images and videos.
- The current packaging process for the portable desktop app targets Windows.

## Roadmap

- **Browser extension integration** to save media from web pages directly to a local project.
- **Image search** to find identical or similar images in a local project using a reference image.

## Getting started

This repository is intended for development and testing the prototype. There is no stable release process for end users yet. Development requires Node.js 22 or later and pnpm 11.7.0.

Run these commands from the repository root.

```bash
pnpm install
pnpm dev
```

By default, the development servers use these addresses.

- [Web interface](http://127.0.0.1:5173/)
- [Local API health check](http://127.0.0.1:3000/api/health)

`pnpm dev` starts the shared package, backend, and frontend in development mode. To run the Electron desktop app separately, start `pnpm dev:web` first, then run `pnpm dev:desktop` in another terminal. See the [documentation index](docs/索引.md) (in Chinese) for more on building and running TagHaven.

## Technology stack

- **Workspace** — pnpm monorepo and TypeScript
- **Frontend** — Vue 3, Vite, and Element Plus
- **Local server** — Node.js, Fastify, Prisma, and SQLite
- **Desktop** — Electron

The frontend and backend live in `apps/`, with shared types in `packages/`. You can develop and test them independently.

## Development checks

Run these commands from the repository root.

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm docs:check
```

Passing these automated checks still leaves hands-on testing of packaged builds on each desktop platform.

## Contributing and feedback

Browse the code, report issues, or discuss improvements on GitHub at [wandering-pointer/tag-haven](https://github.com/wandering-pointer/tag-haven).

Features and data formats may change during prototyping. When reporting an issue, include how you launched TagHaven, the steps to reproduce the problem, and any error messages. Remove personal file paths and other private information before sharing logs.

## License

TagHaven is available under the [MIT License](LICENSE).
