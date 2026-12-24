# Repository Guidelines

## Project Structure

The TypeScript ESM library lives in `src/`. Unit, acceptance, and type tests live in `test/`. Shared fixtures and seeded scenarios live in `test/scenario/`. See `bench/README.md` for benchmark commands and measurement methods.

## Development and Testing

- Run `npm ci` to install the locked development dependencies.
- Run `npm run build` to emit JavaScript and type declarations to `dist/`.
- Run `npm run check` for strict TypeScript and type regression checks.
- Run `npm test` for the build, type checks, Node tests, Chromium checks, and package validation. See the README for individual suites.

Use two-space indentation and `.js` extensions in relative imports. Keep tests on public behavior where possible. When changing query or update semantics, replay the seeded scenarios against the reference model.

## Commits and Pull Requests

Use a short, scoped summary such as `fix: preserve optional collection fields`. In a pull request, explain the user-visible change, link related issues, and list the checks you ran. Keep raw research notes and brainstorming in local scratch directories.

## Agent skills

### Issue tracker

Track issues and specs in GitHub Issues for `PyroSwift-Studio/swiftletDB`.

### Triage labels

Use the default five triage labels.

### Domain docs

Use `docs/api.md`, `docs/offline.md`, and `docs/adr/` for domain terms and architecture decisions.
