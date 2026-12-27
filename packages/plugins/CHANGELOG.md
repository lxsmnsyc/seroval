# seroval-plugins

## 1.9.4

### Patch Changes

- `HeadersPlugin` and `FormDataPlugin` now reject input that lists the same entry more than once by reference. Equal entries that are sent separately still work.

## 1.9.3

### Patch Changes

- `BlobPlugin` and `FilePlugin` now read the name, type and options in binary mode before they wait for the contents.

## 1.9.2

### Patch Changes

- 3d48a49: Fix invalid JavaScript output from `AbortSignalPlugin`, `FormDataPlugin` and `ReadableStreamPlugin` when a compiler drops function source, such as Bun with `--no-compile-function-source`. The plugins now use a copy of each factory's source from their own build when `toString()` returns `[native code]`.

## 1.9.1

### Patch Changes

- bc2a71d: Binary `deserialize` of `AbortSignalPlugin` now refuses a payload that is not an object or has neither `reason` nor `controller` with `SerovalMalformedNodeError`, instead of a raw `TypeError`.
- 358a156: The web plugins now name the plugin and the field in the error they throw in binary mode when input shares a value between plugin values, as they do in JSON mode.

## 1.9.0

### Minor Changes

- a61f67e: Add binary mode, exported from `seroval/binary`. `binary.serialize` streams a value as `Uint8Array` chunks, and `binary.deserialize` rebuilds it from those chunks without evaluating code. It supports the same types as the other modes, references shared between payloads through `binary.createReferenceMap()` or a `binary.createDeserializer()` session, live streams and isomorphic references. Plugins support it through a `binary` section, and every plugin in `seroval-plugins/web` has one.

  The `maxArrayBufferLength` and `maxArrayLength` options of `binary.deserialize` limit the size of the input, 1,000,000 each by default. Typed arrays and `DataView` hold at most 1,000,000 elements in both directions.

  Binary mode errors have the codes `SRV021` to `SRV028`. Its size limits throw `SerovalArrayBufferLimitError` (`SRV027`) and `SerovalArrayLengthLimitError` (`SRV028`), and an invalid limit option throws a `RangeError` with the code `SRV026`.

### Patch Changes

- 113af95: Throw coded seroval errors for the two remaining plain throws in the web plugins. A value shared between plugin values now throws `SerovalPluginValidationError` (`SRV013`) with the plugin tag and field, and deserializing `AbortControllerFactoryPlugin` directly throws `SerovalMalformedNodeError` (`SRV008`). The `code` field needs seroval 1.9.0; the peer range stays `^1.8.0`.
- d0addc1: The documentation moved to https://seroval.pages.dev. The READMEs and the package homepages now link to it. Links to https://seroval.vercel.app redirect there.

## 1.8.1

### Patch Changes

- 4a1b3a8: An AbortSignal that aborts with a Promise while it is being serialized keeps that Promise as its reason. A rejected Promise no longer fails the serialization.

## 1.8.0

### Minor Changes

- 7fe0193: The web plugins check their fields with `validate`. A field with the wrong type now throws `SerovalPluginValidationError`, as the `cause` of the decoding error. The ReadableStream plugin now also checks that its source is a stream. `seroval-plugins` now needs `seroval` 1.8.0 or newer.

### Patch Changes

- 9250406: The web plugins import from `seroval/shared` instead of `seroval`, so a bundle that only reads or only writes does not pull in the other side through them.

## 1.7.8

### Patch Changes

- Harden decoding limits.

## 1.7.7

### Patch Changes

- bb4c3fc: Streamed `Request` payloads now deserialize where stream request bodies are supported. `RequestPlugin` adds `duplex: 'half'` to the request options when the body is a `ReadableStream`, which Chrome 105+ and Node 19.1+ require. Runtimes without stream request bodies ignore the option.

  `RequestPlugin` also keeps the body of a `Request` in runtimes without the `Request.body` getter, such as Firefox. The async parse reads the body with `arrayBuffer()`, and the stream parse pushes that buffer into a new `ReadableStream`.

## 1.7.6

### Patch Changes

- eb60188: Check the File, ImageData, Event and CustomEvent fields during deserialization. The options of each are checked field by field and copied, and ImageData's data must be a `Uint8ClampedArray`.

## 1.7.5

### Patch Changes

- Check the FormData, Headers, Response and Request fields during deserialization.

## 1.7.4

### Patch Changes

- Check that a ReadableStream's stream source is a seroval Stream before deserializing it.

## 1.7.3

No changes in this release.

## 1.7.2

No changes in this release.

## 1.7.1

### Patch Changes

- 2d03651: `serialize`, `toJSON`, `crossSerialize` and `toCrossJSON` now throw when the value contains an async iterable or a `ReadableStream`, as they do for a promise. Before, they sent a stream that never got its values. Use an async or streaming function to send them.

## 1.7.0

### Minor Changes

- 4c0008f: Add `createLiveStream()`, a single-consumer stream that holds one event at a time and resolves each producer write only after the serialized record is accepted. `crossSerializeStream` and `toCrossJSONStream` callbacks may now return a promise; the next record, and the acceptance of the source event behind it, wait for it to settle. Records discovered while parsing an event are emitted after the record that introduces them, one callback runs at a time, `onDone` waits for the last callback and is not called after an output failure, and cleanup runs every callback once. Async iterables and `ReadableStream` values read their next chunk only after the previous record is accepted. Existing streaming plugin lifecycle hooks remain available; parsing a live stream is the preferred way to connect an incremental source.
- f2b7d0c: Raise the supported Node.js floor from `>=10` to `>=20` in `engines`, remove the no-op `typesVersions` from seroval, give seroval-plugins `main`, `module` and `types` fields plus a `typesVersions` entry that points at the emitted `web` declarations, and link the plugins package to the workspace copy of seroval.
- 5ab601f: Add plugin context hooks for parsing an async iterable as a stream source. Use them in the ReadableStream plugin to avoid a separate live-stream producer while keeping backpressure, cancellation, and wire format intact. Upgrade both packages together because the plugin requires the new core hooks.

### Patch Changes

- c643404: The documentation moved to https://seroval.vercel.app. The READMEs and the package homepages now link to it.
- a1e185a: Build with an explicit ES2020 syntax target so the emitted syntax floor no longer follows `engines.node`, keeping nullish coalescing and optional chaining as written.
- be1f32b: Improve tree shaking of web namespace imports in ESM builds while preserving the CommonJS export shape.
- 90e8f73: The web plugins that match instances of a built-in class, such as `URL`, `Blob` and `Headers`, now set `skipPlainObjects`. With a seroval version that supports it, serializing plain objects with these plugins is faster.

## 1.6.12

## 1.6.11

## 1.6.10

## 1.6.9

## 1.6.8

### Patch Changes

- 40d7fd4: Check string, number and `ArrayBuffer` fields at runtime when deserializing the URL, URLSearchParams, Request, DOMException, Event, CustomEvent, Blob, File and ImageData plugins. A field of the wrong type now throws instead of being coerced by the Web constructor.

## 1.6.7

## 1.6.6

### Patch Changes

- 7770e48: Drain async iterables and ReadableStreams iteratively to avoid retaining an async call chain for every streamed value.
- f97aea7: Release ReadableStream reader locks when reading fails during async serialization.

## 1.6.5

### Patch Changes

- Throw when the `AbortController` factory helper is deserialized directly instead of returning its internal function.
- Validate the backing source of an iterator, async iterator, readable stream, and abort signal during deserialization, and export `isStream`.

## 1.6.4

### Patch Changes

- Validate the buffer source of a typed array or `DataView` during deserialization.

## 1.6.3

## 1.6.2

## 1.6.1

### Patch Changes

- f84d457: fix CJS/ESM builds

## 1.6.0

### Minor Changes

- add Temporal support

### Patch Changes

- c9dbda4: Serialized constructors now survive name-preserving bundler transforms (e.g. esbuild `keepNames`, which some platforms apply to hosted code downstream of the app's own build): every nested function in a `toString()`-serialized constructor uses method shorthand, so no bundle-scoped name helper leaks into payloads evaluated in realms that never loaded the bundle.

## 1.5.6

## 1.5.5

### Patch Changes

- serialization fixes

## 1.5.4

## 1.5.3

## 1.5.2

## 1.5.1

## 1.5.0

### Minor Changes

- ac27f21: feat: restricted plugin format

## 1.4.2

## 1.4.1

### Patch Changes

- 3995cc1: security enhancements

## 1.4.0

### Minor Changes

- aae0bc1: Project restructure
