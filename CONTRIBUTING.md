# Contributing

Thanks for helping with seroval. This guide covers how to set up the repository and what a pull request needs.

## Reporting issues

- Use the [issue forms](https://github.com/lxsmnsyc/seroval/issues/new/choose) for bugs and feature requests.
- Ask questions in [Discussions](https://github.com/lxsmnsyc/seroval/discussions).
- Never report a vulnerability in a public issue. Follow the [security policy](./SECURITY.md) instead.

## Repository layout

- `packages/seroval` is the core library.
- `packages/plugins` is `seroval-plugins`, the plugins for Web APIs such as `Request`, `Blob` and `ReadableStream`.
- `benchmark` holds benchmarks.
- `docs` holds the user documentation.

## Setup

You need Node.js 22 or later and pnpm.

```bash
pnpm install
```

`seroval-plugins` uses the workspace copy of `seroval` through its built `dist` folder. Build `seroval` before running the plugins tests:

```bash
cd packages/seroval
pnpm run build
```

## Running tests

Run the tests from each package folder:

```bash
cd packages/seroval
npx vitest run

cd ../plugins
npx vitest run
```

Rebuild `seroval` after changing it, or the plugins tests will run against the old build.

## Type check

CI type checks every package, tests included, with `tsc --noEmit`. Build first, because each package reads the built `dist` of the ones it depends on:

```bash
pnpm recursive run build
pnpm recursive run typecheck
```

To check one package, run `pnpm typecheck` in its folder.

## Property tests

`packages/seroval/test/properties` holds property-based tests written with [fast-check](https://fast-check.dev). They run with the rest of `npx vitest run` at 200 runs per property, and in CI. Most of the type-by-type example tests were replaced by them, so a new type or mode gets a generator there before it gets an example test.

- `round-trip.test.ts` and `async-round-trip.test.ts` generate values with shared references, cycles, flags and error traits, send them through every sync, async and streaming mode, and check that the decoded value has the same shape, key order and entry order. They also check that `serialize` and `crossSerialize` output never contains `</script`, `<!--`, U+2028 or U+2029, and that disabled features still round trip.
- `binary-round-trip.test.ts`, `binary-api.test.ts` and `scale.test.ts` do the same for binary mode, its abort signals, plugin stream sources and large payloads.
- `stream-model.test.ts` and `session-model.test.ts` are model tests: they run generated sequences of calls on `createStream` and on a `createDeserializer` session, and compare the result with a small model after every call. The session model pushes the bytes of payloads in chunks, ends and aborts them and reads `pending`.
- `binary-reference.test.ts` checks that a registered function is never called, and `binary-rejection.test.ts` that binary refuses symbols that are not well-known and a reference key the receiver does not have.
- `untrusted-json.test.ts` and `untrusted-binary.test.ts` change fields or bytes of the output at random and check that the decoders reject bad input with an Error, without overflowing the stack, leaving an unhandled rejection or changing a built-in prototype.
- `test/output.test.ts` is a snapshot of the output text for one example of each kind of value. The property tests do not check the text, so read its diff when output changes.

`packages/plugins/tests/properties` does the same for the web plugins, with the plugin values mixed into the core generator so they sit inside arrays, objects, Maps, Sets, errors, cycles and promises. The `Headers`, `URL`, `Request`, `Blob` and other values come from `values.ts`, and `compare.ts` extends the core comparison to what each plugin keeps. `generators.ts` binds the core `createGenerators` of `packages/seroval/test/properties` to the built `seroval`, so the values come from the same copy as the decoder under test.

- `round-trip.test.ts` sends the values through every synchronous, async, streaming and binary mode (including a deserializer session and chunked bytes), and checks shared plugin values, plugin values inside promises, script-safe output, and that modes that cannot read bytes refuse a `Blob`, `File` or stream with a Seroval error.
- `untrusted-json.test.ts` and `untrusted-binary.test.ts` change plugin nodes and bytes at random, and write payloads that fit no plugin under the tag of a real one. The decoders must refuse them without calling a method of the input, leaving an unhandled rejection or changing a built-in prototype. The payloads are mostly what the real plugin writes for a generated value, with up to two fields replaced, so they get past the validators. Every decoder must throw a Seroval error.
- The example tests that stay are the ones for what a property cannot say: exact error codes, a browser without `Request.body`, a missing Web API, stream cleanup and lifecycle, name-preserving transforms and hostile payloads written byte by byte.
- `tests/web/output.test.ts` is a snapshot of the output text for one example of each plugin.

`packages/transport/test/properties` does the same for `@seroval/transport`. Its `generators.ts` binds the core `createGenerators` of `packages/seroval/test/properties` (value generator, async value generator and comparison) to the built `seroval`. The core tests bind it to the sources in `test/properties/source.ts`. Build `seroval` before running it, since the transport reads the built `seroval`.

- `round-trip.test.ts` sends generated values, and values with promises, streams and async iterables, through every format (`json`, `js`, `binary`) over every carrier (direct messages, frames cut at random places, web streams, `Response`, Node streams). It also checks that `sharedRefs` shares references across values only when it is set, and that a thenable value is refused and its `then` never called.
- `frame.test.ts` encodes and decodes frames, cuts the bytes at every boundary and in random chunks (including empty ones), and feeds the decoder random and changed bytes. It must fail with a `SerovalTransportError` or decode.
- `untrusted.test.ts` changes the messages and the bytes a reader gets, over web streams, `Response` and Node streams. The `js` format is not in it: its reader evals its input, so it is for trusted writers only and is not fuzzed. The reader must fail with a seroval or transport error, never hang, and settle every promise and stream it handed out. `form.test.ts` does the same for form data and checks files, blobs and form data inside values.
- `read-frames.test.ts` checks that the frame readers cancel their source on a malformed frame and on an abort, push nothing after they stopped, and take their listener off the signal.
- `lifecycle.test.ts` stops a stream half way (writer `close` and `cancel`, abort signals, `reader.end`) and checks that every promise and stream settles. `keys.test.ts` checks the keys of one reader and writer against a model.
- The example tests that stay are the ones for what a property cannot say: the wire shape of a message, exact error messages, backpressure, stream cleanup, memory and timing.

To search longer, run them from the package folder with more runs:

```bash
cd packages/seroval
FUZZ_RUNS=2000 pnpm fuzz

cd ../plugins
FUZZ_RUNS=2000 pnpm fuzz

cd ../transport
FUZZ_RUNS=2000 pnpm fuzz
```

These environment variables control a run:

- `FUZZ_RUNS`: runs per property (default 200 in `npx vitest run`, 5000 in `pnpm fuzz`).
- `FUZZ_SEED` and `FUZZ_PATH`: replay the failure that fast-check printed.
- `FUZZ_STRICT_ERRORS=1`: also require the decoders to throw seroval's own errors, which finds input they do not validate yet.

CI uses a new random seed on every run, so a property can fail on a change that did not cause it. A failing property prints its seed and path. Replay it with `FUZZ_SEED=<seed> FUZZ_PATH=<path> npx vitest run test/properties` (`tests/properties` in `packages/plugins`). Such a failure is a real bug in seroval or in the generator, not a flake: do not rerun until it passes. Report it, or fix it with a property or a regular test in `test/` that fails first.

`packages/seroval/vitest.config.ts`, `packages/plugins/vitest.config.ts` and `packages/transport/vitest.config.ts` set a 30 second timeout per test, because a property makes hundreds of runs. One run that never settles fails after 30 seconds and prints its seed.

## Linting and formatting

Run both from the repository root:

```bash
pnpm exec oxlint
pnpm exec oxfmt
```

## Pull requests

- Keep each pull request to one change.
- Add tests for new behavior and for every bug fix. A bug fix test should fail without the fix.
- Lint with [oxlint](https://oxc.rs/docs/guide/usage/linter) and format with [oxfmt](https://oxc.rs/docs/guide/usage/formatter). The configuration is in `oxlint.config.ts` and `oxfmt.config.ts`.
- Add a changeset for any change that affects users. Skip it for changes to tests, docs, CI or benchmarks.

```bash
pnpm cs:add
```

Pick `patch` for fixes and `minor` for new features. Write one or two sentences that a user of the package would understand. Describe the visible effect, not the internal change.

## Compatibility

seroval output is often produced by one version and read by another, for example on a server and a client. Keep these rules in mind:

- Do not change the serialized output format or the JSON node format without discussing it first in an issue.
- New node fields must be optional, so older readers can ignore them.
- `fromJSON` and `fromCrossJSON` must stay safe for untrusted input. Validate every node field you read. Do not call methods on values taken from the input.
- `compileJSON` and the JavaScript output of `serialize` are only for trusted input. They do not need the same validation.

## Code of conduct

This project follows the [Code of Conduct](./CODE_OF_CONDUCT.md). By taking part, you agree to follow it.
