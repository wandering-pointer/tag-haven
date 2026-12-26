# TagHaven

English | [简体中文](README.zh-CN.md)

**Tag local audio, video, and images so you can find and reuse them later.**

TagHaven helps you organize your personal media collection. Add tags and notes by topic, scene, or intended use, then find files by tag, keyword, or folder. TagHaven focuses on audio, video, and images, but you can also add, tag, and search other file types.

> **TagHaven is a prototype.** Features, the interface, and data formats may change. Try a sample project first and back up your originals before working with important files.

## Features

- **Organize files with tags.** Add or remove tags in bulk, manage preset tags, and group tags for quick access.
- **Find files.** Filter by tag, filename keyword, or folder, or browse files that have no tags yet.
- **Preview files and add notes.** Preview supported text and image files, save notes for each file, and generate thumbnails for images and videos.
- **Maintain your projects.** Scan for files to add, reconnect originals after moving them, and rebuild the search index when needed.
- **Back up or move a project.** Each project folder holds the originals, JSON metadata, and a rebuildable SQLite search index. Copy the whole folder to back up or transfer the project.
- **Choose your interface language.** Select Simplified Chinese or English in Settings, or follow your system language.

## Data and privacy

TagHaven runs locally and requires no account or cloud service. Your originals stay on your computer. JSON files in the project folder store tags, notes, and other metadata. SQLite speeds up searches. If the index becomes corrupted, you can rebuild it from the JSON files.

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

The frontend and backend live in `apps/`, with shared types in `packages/`. You can develop and test them independently. The project's JSON files are the source of truth for metadata. SQLite stores a searchable index derived from that metadata.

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
