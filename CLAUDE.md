# seroval

pnpm monorepo. Node 22 or later. Read `CONTRIBUTING.md` for setup and the pull request rules.

## Packages

- `packages/seroval`: the core. Entry points `.`, `./binary`, `./read`, `./write`, `./shared`, `./validator`.
- `packages/plugins` (`seroval-plugins`): plugins for Web APIs such as `Request`, `Blob` and `ReadableStream`.
- `packages/transport` (`@seroval/transport`): sends seroval streams over `fetch`, Node streams, WebSockets and workers.
- `packages/rpc` (`@seroval/rpc`): RPC over transport. Not published past `0.0.1-stage` yet.
- `website`: the docs site (Vite). Pages are in `website/src/content/docs`.
- `benchmark`: benchmarks.
- `roadmaps/`: parallel roadmaps. Each has its own `CLAUDE.md` for agents working on a node.

`packages/seroval/src`:

- `core/tree` and `core/cross`: the string and JSON modes (`serialize`, `toJSON`, `crossSerialize`, `toCrossJSON` and their readers). `core/context` holds their parsers, serializers and deserializer.
- `binary/`: binary mode. `nodes.ts` has the node types, `encoder.ts` the byte helpers. The format is documented in `website/src/content/docs/binary-format.md`.
- `core/error-catalog.ts`: every error code (`SRV###`). Codes are append-only. Never change or reuse one.

## Build and test

Other packages import the built `dist` of their dependencies. Build before testing:

- Build `packages/seroval` before testing `plugins`, `transport` or `rpc`, and after every change to it.
- `packages/seroval/test/package-exports.test.ts` reads `packages/seroval/dist`, so build before running the seroval suite too.
- Build `plugins` and `transport` before running the website dev server or the `rpc` tests.

```bash
cd packages/seroval && pnpm build && npx vitest run
cd packages/plugins && npx vitest run
```

Run vitest from the package folder. Filter with a path: `npx vitest run test/binary`.

The fast-check property tests are in `packages/seroval/test/properties`, `packages/plugins/tests/properties` and `packages/transport/test/properties` and run with each suite. `FUZZ_RUNS=2000 pnpm fuzz` in any of these packages runs them longer, and `FUZZ_SEED` and `FUZZ_PATH` replay a failure. Prefer extending a property to adding an example test for a type.

## Lint and format

- Run oxlint and oxfmt only on the files you changed, and fix only what you added. Other errors already on the base are not yours to fix in the same PR.
- Never run oxfmt on website markdown. It rewrites the tables and prose layout.
- Follow the repo's TypeScript style: for-of loops instead of callback Array methods, function declarations whose names start with a verb.

## Design rules

- `fromJSON`, `fromCrossJSON` and binary `deserialize` must be safe for untrusted input. Validate every field and byte read. Never call a method on a value taken from the input.
- Guard every place that resolves or awaits a decoded value. Native `resolve` and `await` call `then` on a thenable.
- `compileJSON` and the code that `serialize` outputs are for trusted input only. They need no validation.
- The cores of `seroval` and `rpc` use no Web APIs (no `AbortSignal`, no `Transferable`). Bindings to Web APIs go behind an entry point or in a plugin.
- Each entry point owns its API. Never re-export one entry point's API from another.
- Binary mode identifies typed arrays with enum tags and `instanceof`, not constructor names.
- Payloads are not compatible across versions, so the binary format has no version byte.
- The rpc `PROTOCOL_VERSION` stays `1` until the first real publish.

## Branches and releases

- `main` holds the released line. A minor release may be prepared on `release/<version>`. While one is open, pull requests target it, and it merges into `main` before the version PR. With none open, pull requests target `main`. Check with `git branch -r`.
- `release/1.8.x` takes security fixes only. Other fixes are not backported.
- When merging a release branch into `main`, or `main` into a release branch, keep every hunk from both sides. Never take one side whole.
- Pull requests open as drafts. CI skips drafts and runs once they are marked ready. Wait until CI has seen the last push before `gh pr ready`, or the run is cancelled.
- Add a changeset (`pnpm cs:add`) for any change users see: `patch` for fixes, `minor` for new features. Skip it for tests, docs, CI, benchmarks and unreleased features.
- Packages version independently. Never set `linked` or `fixed` in `.changeset/config.json`.

## Docs

- Write docs as if the current branch is published. No "not released yet" notes.
- Report a vulnerability through `SECURITY.md`, never in a public issue or pull request.
