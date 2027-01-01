# seroval

## 1.9.14

### Patch Changes

- da5c05f: Binary `deserialize` and `createDeserializer` now count what a plugin gets again through a value that another plugin built. Such a value counted only when it was a string, a buffer or an error message. Any other value now counts as the data that plugin was given, so a plugin that hands on its data in a field or a list no longer makes repeats of it free. A long chain of plugin values that each hold the next can now reach the limit and throw `SerovalBinaryWorkLimitError` (SRV029). Raise `maxRepeatedPluginBytes` for a trusted sender of such data.

## 1.9.13

### Patch Changes

- 32b97d8: Binary `deserialize` and `createDeserializer` now count the strings and buffers that a plugin gets again through an array, object or other container that its data names more than once, and those in a value that a stream sends again. Past the limit they throw `SerovalBinaryWorkLimitError` (SRV029). References that point back at a parent are not counted. The new `maxRepeatedPluginBytes` option raises the limit for a trusted sender of large linked data. A `Plugin` node whose data is not complete yet, because an id in it is not declared or a container in it is still open, is rejected with `SerovalMalformedBinaryTypeError` (SRV022). Once a payload passes a work limit, every later payload that shares its reference map stops with SRV029 too.
- 32b97d8: `fromJSON`, `fromCrossJSON` and binary `deserialize` now reject an object that holds anything other than the serializer's own iterator node under `Symbol.iterator` or `Symbol.asyncIterator`. They throw `SerovalMalformedNodeError` (SRV008) in the JSON modes and `SerovalMalformedBinaryTypeError` (SRV022) in binary mode.

## 1.9.12

### Patch Changes

- ea65dec: Binary `deserialize` and `createDeserializer` now count a stream event only once its value exists. An event that named a missing value was counted before it failed, so the same value sent again was not counted.
- d6b09ab: Binary `deserialize` now stops the payload when the work limit (SRV029) is passed while a promise settles. It used to reject only that promise and keep decoding, which left later values uncounted.

## 1.9.11

### Patch Changes

- Binary `deserialize` and `createDeserializer` now count more of the data that plugins get again, such as typed arrays, bigints, error messages, long keys, and what promises and streams deliver. Past the limit they throw `SerovalBinaryWorkLimitError`.
- Binary mode now decodes a plugin value whose `binary.serialize` returned the value of another plugin.

## 1.9.10

### Patch Changes

- Binary `deserialize` and `createDeserializer` now send a stream event once its value is complete, and give a plugin its data once every write that can come first is applied, so later input cannot change either one.
- Binary `deserialize` and `createDeserializer` now reject every plugin whose data holds a value that is still open.

## 1.9.9

### Patch Changes

- Binary `deserialize` and `createDeserializer` now accept the frozen, sealed or non-extensible state of a value only while the value is being built, so later input cannot change a value that was already delivered.

## 1.9.8

### Patch Changes

- Limit the Unicode property escapes in the `RegExp` values of all records or payloads that share references. The new `maxSessionRegExpEscapes` option of `fromCrossJSON`, `createCrossDeserializer`, binary `deserialize` and `createDeserializer` sets the limit, 1,024 by default.
- Binary `deserialize` and `createDeserializer` now copy many small chunks together while they wait for the rest of a node, so memory use follows the bytes received.

## 1.9.7

### Patch Changes

- 3e5d18a: Keep the keys of an array that are not indices, such as the `index`, `input` and `groups` of a `RegExp.prototype.exec` result. Every mode sends them, and the decoders reject an index or `length` given as one of them.
- 8eff23e: Apply the node id bound to every reference that binary `deserialize` reads.
- fd87d72: Make large `crossSerializeStream`, `crossSerialize` and `serialize` output cheaper to encode in Node.js when it contains promises, streams or iterators. The text itself is unchanged.
- 7ef40fd: Fix invalid JavaScript output when a compiler drops function source, such as Bun with `--no-compile-function-source`. seroval now uses a copy of each helper's source from its own build when `toString()` returns `[native code]`.

## 1.9.6

### Patch Changes

- Binary `deserialize` now rejects a second assignment to a container slot that was already set. This stops a later chunk from overwriting a value after a plugin has validated it.

## 1.9.5

### Patch Changes

- 44a94cf: Reject node ids far past the ids declared before them in `fromJSON`, `fromCrossJSON` and binary `deserialize`.

## 1.9.4

### Patch Changes

- Count array holes against the input size in binary mode. Past the first 64, each hole must be matched by a byte of input, across every payload of a reader. A few bytes can no longer claim large sparse arrays.
- bc2a71d: Binary `deserialize` now reports a plugin that throws on a forged payload as a `SerovalDeserializationError`, as `fromJSON` does, instead of the raw `TypeError`, `RangeError` or `DOMException`.
- Limit the work that binary input can ask for. Waits on plugin payloads are shared. Their steps, and the strings and buffers handed to plugins again, may only grow with the input. Past that the reader throws `SerovalBinaryWorkLimitError` (SRV029). A payload that fails now also fails the values it left unfinished, so later payloads no longer wait on them forever.
- Refuse decoded values that could be adopted as thenables. `fromJSON`, `fromCrossJSON` and binary `deserialize` now reject an object that would get a `then` method. They also reject a reference or a plugin value that is a thenable other than a native promise.
- ae7b162: Keep `Object.freeze`, `Object.seal` and `Object.preventExtensions` on an empty array in `serialize`, `compileJSON` and `crossSerialize` output.
- e983150: An error with the own `name` `'Error'` keeps that name after a round trip, including an `AggregateError`. An `AggregateError` with its default name no longer sends a `name`. An `AggregateError` subclass that does not set its own `name` now decodes with its class name, as an `Error` subclass already did.
- b2bfc7c: A frozen, sealed or non-extensible `Map` or `Set` keeps that state after it is decoded, in every mode including binary.
- d621c23: Reject a reference node whose id no earlier node declared in `fromJSON` and `fromCrossJSON`. They returned `undefined` for it before, which hid a payload that was edited or built in the wrong order. A `fromCrossJSON` call per chunk without a shared `refs` map now throws on a cross-chunk reference instead of returning `undefined`.
- 810e45c: The code that `serializeAsync`, `crossSerializeAsync`, `crossSerializeStream` and `compileJSON` output now marks each rejected promise as handled, as `fromJSON` and binary `deserialize` do. A rejected promise in a field nobody reads no longer causes an unhandled rejection.
- 5712b37: Fix `serialize` and `crossSerialize` output for a stream that sends the object holding it. The stream got `undefined` instead of that object.
- 321928b: Fix `crossSerializeStream` and `toCrossJSONStream` reading a shared value before it is defined when a stream that already ended is serialized next to another reference to that value. The events of such a stream now parse after the value that holds the stream.
- c49d00d: Fix `createStream` and serialized streams when a listener throws, subscribes or sends events during delivery. A listener that throws from `throw` or `return` no longer leaves the stream open: the stream ends first, the other listeners still get the event, and the first error is rethrown afterward. A listener that throws from `next` no longer stops the listeners after it from getting the value. A listener added inside a `next` callback now gets that value once instead of twice, and a listener that ends the stream during its own replay no longer gets a second end. A listener that unsubscribes and subscribes again inside a callback no longer makes the listener list grow.

  A `next`, `return` or `throw` sent from inside a listener now returns before the other listeners see the event. They get it after the current event has reached every listener, so every listener sees the events in the order they were sent.

- bb06449: Fix a value shared by several stream events decoding as `undefined` or failing with `m is not a function` in `serializeAsync`, `crossSerializeAsync`, `toJSONAsync` and `toCrossJSONAsync`. The first place in the output that uses a shared value now defines it.
- 67134d9: Keep the entry order of a Map or Set that holds a cycle (itself or an ancestor) in `serialize`, `serializeAsync`, `crossSerialize` and `crossSerializeAsync`. An entry that refers to its container no longer moves ahead of the entries before it, and the entries after it keep their place.
- c2fde88: Keep the key order of an object that holds a cycle (itself or an ancestor) in `serialize`, `serializeAsync`, `crossSerialize` and `crossSerializeAsync`. A key whose value refers back to the object no longer moves behind the keys that follow it.
- 7df7a32: Throw a Seroval error from `fromJSON` and `compileJSON` when the payload root is not an object, or its `f` is not an integer, or its `m` is not an array of non-negative integers. They used to throw a bare `TypeError`. A payload without `f` is now rejected too, where it used to decode with every feature enabled. `toJSON` always writes `f`.

## 1.9.3

### Patch Changes

- c167447: Send a subclass of a typed array or `DataView`, such as a Node.js `Buffer`, with only the bytes it covers.

## 1.9.2

### Patch Changes

- 3bb0845: Settle decoded promises in `fromJSON` and `fromCrossJSON` only after the whole value is built.

## 1.9.1

### Patch Changes

- edaa341: Fix: harden promise settlement in the binary deserializer.

## 1.9.0

### Minor Changes

- a61f67e: Add binary mode, exported from `seroval/binary`. `binary.serialize` streams a value as `Uint8Array` chunks, and `binary.deserialize` rebuilds it from those chunks without evaluating code. It supports the same types as the other modes, references shared between payloads through `binary.createReferenceMap()` or a `binary.createDeserializer()` session, live streams and isomorphic references. Plugins support it through a `binary` section, and every plugin in `seroval-plugins/web` has one.

  The `maxArrayBufferLength` and `maxArrayLength` options of `binary.deserialize` limit the size of the input, 1,000,000 each by default. Typed arrays and `DataView` hold at most 1,000,000 elements in both directions.

  Binary mode errors have the codes `SRV021` to `SRV028`. Its size limits throw `SerovalArrayBufferLimitError` (`SRV027`) and `SerovalArrayLengthLimitError` (`SRV028`), and an invalid limit option throws a `RangeError` with the code `SRV026`.

- 53aa084: - Every error that seroval throws because of the data extends `SerovalError` and has a `code` from `SRV001` to `SRV028`. Each code has a page at `https://seroval.pages.dev/docs/errors/<code>`.
  - `name` is the class name, such as `'SerovalMalformedNodeError'`, instead of `'Error'`.
  - `step` is `'parse'`, `'serialize'` or `'deserialize'`. The three step wrappers take the code of the error they wrap.
  - Errors carry the fields their code needs, such as `path`, `nodeType`, `nodeId`, `tag` and `limit`.
  - Production messages hold the code, the step and the link, such as `Seroval SRV008 (deserialize): https://seroval.pages.dev/docs/errors/SRV008`.
  - Development messages are rewritten, and parse errors end with the path to the failing value. Code that matches message text must check `code` instead.
  - A buffer larger than `maxBase64Length` has a `SerovalBase64LimitError` (`SRV020`) as its `cause` instead of a `RangeError`.
  - An invalid `maxBase64Length` option is still a `RangeError`, now with the code `SRV019`.
  - Add `SerovalStreamConsumedError` and `SerovalStreamOutputError`.
  - Add `ERROR_CODES`, `getCatalogEntry`, `getDevMessage`, `getProdMessage` and `DOCS_ERRORS_URL` to read the catalog.
- 1f8d94e: `seroval`, `seroval/read`, `seroval/write` and `seroval/shared` no longer export `v`. Import the validators from `seroval/validator`.
- 03243ef: Typed array nodes in JSON and JavaScript output name their constructor with a numeric tag in `s` instead of a name in `c`. JSON written by an earlier version that contains a typed array cannot be decoded by this version, and the reverse.

### Patch Changes

- bca1302: A deserialized async iterable now rejects the promise returned by `next()` when its stream has already ended with an error. It used to throw synchronously instead.
- d0addc1: The documentation moved to https://seroval.pages.dev. The READMEs and the package homepages now link to it. Links to https://seroval.vercel.app redirect there.

## 1.8.6

### Patch Changes

- Reject boxed values in `fromJSON` and `fromCrossJSON` unless they wrap a boolean, number, string or bigint.

## 1.8.5

### Patch Changes

- dda11d7: An iterable that yields itself, and then another value, keeps that later value when `serialize` or `crossSerialize` is evaluated. The later value used to be dropped.

## 1.8.4

### Patch Changes

- 7969ea8: Harden RegExp validation in the deserializer.

## 1.8.3

### Patch Changes

- Harden input validation for iterator values in the deserializer.

## 1.8.2

### Patch Changes

- Stop capturing a stack trace when deserializing `Error` and `AggregateError` nodes.

## 1.8.1

### Patch Changes

- 0d5c590: `fromJSON` and `fromCrossJSON` now decode a well-known symbol that appears more than once in a value. The second use used to become `undefined`, or failed as a malformed node when it was an object key. A value with two iterables or async iterables, such as `[gen1, gen2]`, hit this.

## 1.8.0

### Minor Changes

- 7fe0193: Add the optional `validate` plugin field and the `v` validators. `validate` lists a validator for each field of a plugin's node. When `deserialize` reads a listed field with `ctx.deserialize`, the decoded value is checked first, and `SerovalPluginValidationError` is thrown if it fails. It applies to `fromJSON`, `fromCrossJSON` and `createCrossDeserializer`. The validators are exported as `v` from `seroval`, and as a module from `seroval/validator`.
- d1ada33: Add the `seroval/read`, `seroval/write` and `seroval/shared` entry points, so bundlers can put reading and writing in separate chunks.

  - `seroval/read` exports `fromJSON`, `fromCrossJSON`, `createCrossDeserializer` and `deserialize`.
  - `seroval/write` exports the serializers, `Serializer` and `getCrossReferenceHeader`.
  - `seroval/shared` exports what both sides use, such as `createPlugin`, `Feature`, `Stream` and the errors. `seroval/read` and `seroval/write` also export it.
  - `seroval` still exports everything. All entry points load the same chunks, so classes keep one identity.

## 1.7.10

### Patch Changes

- 7ae5573: Fix several parser edge cases:

  - The async parser no longer leaves a rejecting promise unhandled while an earlier sibling is still pending.
  - The stream parser removes queued records in constant time, so a consumer that applies backpressure no longer makes emission quadratic.
  - A failed parse no longer leaves ids in a caller-owned `refs` map, so later calls and `Serializer` writes define those values again.
  - The stream parser counts only the first settlement of a promise whose `then` calls back more than once.
  - Arrays with more than 1,000,000 holes are rejected with a `SerovalParserError` instead of exhausting memory.
  - `Buffer` and other typed array subclasses serialize as their base typed array, and the typed array size limit applies to them.

## 1.7.9

### Patch Changes

- Harden decoding limits.

## 1.7.8

### Patch Changes

- Harden string encoding and stream error handling.

## 1.7.7

### Patch Changes

- Serialization reads an object's class from its prototype instead of its `constructor` property, and reads `Date`, Temporal, typed array and `DataView` values through the built-in methods and getters instead of properties on the value. An object whose own `constructor` names a built-in class is now serialized as a plain object, and an object that only inherits a built-in prototype, such as `Object.create(Date.prototype)`, is rejected.
- 00e3abf: Bundles that never create a live stream no longer include the `LiveStream` class: about 570 bytes gzipped less for `toJSONAsync`, `fromJSON` or `fromCrossJSON` on the production ESM build, measured with seroval's bundle size report. An object made with `Object.create(LiveStream.prototype)` is no longer treated as a live stream.

## 1.7.6

### Patch Changes

- Read a RegExp's pattern and flags through the `RegExp.prototype` getters, so own `source` or `flags` properties on the value no longer change the output.

## 1.7.5

### Patch Changes

- d85ec3f: Keep two round-trip cases intact. An object whose own `constructor` key holds a falsy value, such as `{ constructor: undefined }`, now keeps `Object.prototype` instead of coming back with a null prototype. A null-prototype object with an own `__proto__` key, or any object serialized with `Feature.ObjectAssign` disabled, no longer turns equal-looking values such as two `new Set()` into one shared object in `serialize`, `crossSerialize` and `compileJSON` output.

## 1.7.4

No changes in this release.

## 1.7.3

### Patch Changes

- 3a60f79: Republish the 1.7.2 changes through CI with npm provenance. 1.7.2 was published manually without an attestation, so pnpm's `trustPolicy: no-downgrade` refused to install it (#278). No code changes.

## 1.7.2

### Patch Changes

- 737afa1: `fromJSON` and `fromCrossJSON` no longer cause unhandled rejections. A payload with a rejected promise in a field the caller never reads could stop a Node.js process. Code that awaits the promise still gets the rejection.

## 1.7.1

### Patch Changes

- b703710: `createCrossDeserializer` no longer causes unhandled rejections. This covers a rejected promise that the caller never reads, and a pending promise that `abort` rejects. Code that awaits the promise still gets the rejection.
- 2d03651: `serialize`, `toJSON`, `crossSerialize` and `toCrossJSON` now throw when the value contains an async iterable or a `ReadableStream`, as they do for a promise. Before, they sent a stream that never got its values. Use an async or streaming function to send them.
- 2c25bf3: `serialize`, `toJSON`, `crossSerialize` and `toCrossJSON` now send a `createStream` stream that has ended with all its events. A stream that is still open, or a live stream, now throws. Before, they sent an empty stream that never ended.

## 1.7.0

### Minor Changes

- 9a75aae: Add the `assignSharedRefsOnly` option to `crossSerialize` and `crossSerializeAsync`. It stores only the values the output reads more than once in `$R`, which makes shorter output when no later script refers back to it.
- f3f39de: Add `createCrossDeserializer`, a session for cross-reference JSON records that tracks unsettled promises and open streams, reports how many are still pending, and can abort them with a caller-supplied reason when the transport fails.
- 2324090: Streams serialized from a live stream in streaming mode are rebuilt with a live receiver: it keeps history only until its first listener subscribes, then forwards each value without retaining it and refuses a second listener. Replay streams and existing serialized data are unchanged, and readers that ignore the marker build a replay receiver.
- 4c0008f: Add `createLiveStream()`, a single-consumer stream that holds one event at a time and resolves each producer write only after the serialized record is accepted. `crossSerializeStream` and `toCrossJSONStream` callbacks may now return a promise; the next record, and the acceptance of the source event behind it, wait for it to settle. Records discovered while parsing an event are emitted after the record that introduces them, one callback runs at a time, `onDone` waits for the last callback and is not called after an output failure, and cleanup runs every callback once. Async iterables and `ReadableStream` values read their next chunk only after the previous record is accepted. Existing streaming plugin lifecycle hooks remain available; parsing a live stream is the preferred way to connect an incremental source.
- f2b7d0c: Raise the supported Node.js floor from `>=10` to `>=20` in `engines`, remove the no-op `typesVersions` from seroval, give seroval-plugins `main`, `module` and `types` fields plus a `typesVersions` entry that points at the emitted `web` declarations, and link the plugins package to the workspace copy of seroval.
- 8a95987: Add the optional `skipPlainObjects` plugin field. A plugin that sets it to `true` is not tested against plain objects, which makes parsing faster when most values are plain objects.
- 5ab601f: Add plugin context hooks for parsing an async iterable as a stream source. Use them in the ReadableStream plugin to avoid a separate live-stream producer while keeping backpressure, cancellation, and wire format intact. Upgrade both packages together because the plugin requires the new core hooks.

### Patch Changes

- 6d92c38: - Export `SerializeOptions`, `SerializeAsyncOptions`, `ToJSONOptions` and `ToJSONAsyncOptions`, the option types of `serialize`, `serializeAsync`, `toJSON` and `toJSONAsync`.
  - Mark `Feature.ArrowFunction` and `SerovalMissingReferenceError` as deprecated. Neither has any effect.
- 8b4214f: Reuse the resolved plugin list when the same `plugins` array is passed again, so each call no longer rebuilds it.
- b7edc16: Create leaf nodes with only their `t`, `i` and `s` fields, cutting tree memory for primitive-heavy payloads.
- dcf9a69: Report the depth limit error with its own error code.
- e118511: Derive the well-known symbol name and lookup tables and the error constructor names from their single source tables.
- 1e13e04: Avoid temporary reference lookup wrappers in the parsers and resolve named references with one registry lookup.
- c643404: The documentation moved to https://seroval.vercel.app. The READMEs and the package homepages now link to it.
- 3234e88: Honor `depthLimit` in every serializer entry point and in `fromJSON`, wrap failures raised while emitting output in `SerovalSerializationError`, and report a node id that is assigned twice with `SerovalConflictedNodeIdError`.
- a1e185a: Build with an explicit ES2020 syntax target so the emitted syntax floor no longer follows `engines.node`, keeping nullish coalescing and optional chaining as written.
- 3b49dc3: Inline feature bits inside the library with an internal `const enum`. The exported `Feature` enum is unchanged.
- d171f53: Replace the `isValidIdentifier` regex and first-character string slice with a `charCodeAt` scan.
- 641e424: `serialize` and `serializeAsync` no longer add an unused placeholder variable to every payload that contains a `Map`. It is now declared only when a `Map` entry needs it, so a plain `Map` serializes to `new Map([...])`.
- 26d263f: Define the global `__SEROVAL_REFS__` store on the first `createReference` call instead of at import time, and mark the package side-effect free so bundlers can drop unused modules.
- 20de609: Export the `Stream`, `Sequence` and `LiveStream` classes so bundlers can drop them when unused.
- f0ff974: Merge duplicated node creators, promise result and stream call handlers, and share one Temporal name table.
- bd9cac0: Skip the escape loop for strings that need no escaping, escape the rest by switching on `charCodeAt`, and decode escapes without a per-match `replace` callback.
- 5426ea8: Check extensibility first when reading object flags so ordinary objects need one native call.
- 0cb3c78: Omit trailing empty fields when creating nodes.
- 090f5be: Generate deferred assignment expressions in one pass without an intermediate array or merged assignment objects.
- 37ed929: Walk object properties with Object.keys instead of Object.entries so parsing no longer allocates a key/value pair per property.
- 11c4446: Replace internal plugin context wrapper classes with plain objects so Rspack and webpack can tree-shake unused parser, serializer, and deserializer modules.
- a758b08: Preserve reserved own property names in cyclic objects and retain Error `__proto__` data properties without changing their prototypes.

  Compatibility note: Error `__proto__` fields previously dropped are now preserved as own data properties. Copying these results with `Object.assign({}, value)` can change the destination's prototype. Use `{ ...value }` for shallow copies; later merges still require safe handling.

- 93adf62: Size parser child arrays up front, and stop awaiting primitives in the async parser.
- 96a3214: Release private references and cleanup callbacks when a Serializer closes, prevent reentrant completion, and finish other writes' cleanup when a callback throws.
- f698afa: Release stream parser subscriptions and buffered nodes after use, and complete serialization once after buffered chunks are emitted.
- e5d493e: Classify object keys with a first-character check so the serializer only parses keys that can be numeric, and emit deferred key assignments through one helper.
- 883f47f: Share the parser's marked reference set with serializer contexts instead of copying it, so streaming serializers no longer pay O(references) per emitted node.
- d1cbe82: Streaming serializers reuse one plugin context per depth, so values handled by plugins no longer allocate a new context each.
- a295de9: Classify objects once in a shared `getObjectKind` helper so the sync, stream and async parsers no longer carry separate copies of the class checks and feature gates.
- f907408: Preserve stream event order during async parsing and wait for earlier chunks before completing. Live writes are accepted after their parsed event is placed.

  Stop sources on parse or output failure, forward cancellation reasons, and release owned callbacks and records. Keep the original error when cleanup also fails, reject cleanup failures after otherwise successful parsing, and retain existing streaming plugin lifecycle hooks.

  Keep incidental primitive callback returns synchronous. Only objects and functions are inspected for thenables, and the callable `then` is invoked without reading its `call` property.

  Disposing `crossSerializeStream` or `toCrossJSONStream` no longer invokes `onDone`: disposal abandons output rather than completing it. Callers that close a response in `onDone` must also close it when disposing. `Serializer.close()` still invokes `onDone`. A failed `Serializer.write()` only stops that write; sibling streams and subsequent writes remain active. `SerializerOptions.onError` remains required.

- 258c8e3: `toJSON`, `crossSerialize` and `toCrossJSON` now throw when the value contains a promise, like `serialize` already did. Before, they sent a promise that never settled. Use an async or streaming function to send promises.
- fa4f346: Allow bundlers to remove unused iterator factories from consumers that do not need deserialization.
- 7d2153c: Keep unused symbol and constant tables out of consumer bundles and register the reference store with one global lookup.
- e70d7f6: Remove unused parser and deserializer context state and share guarded typed-array and DataView decoding.
- 5a49e1a: Unify `TypedArray` and `DataView` node creation, parsing, and serialization helpers.

## 1.6.12

### Patch Changes

- d0a7135: Preserve cyclic Map entries when deferred assignments remove placeholders, and bound generated assignment chains so large graphs can be evaluated.
- 7d052a4: Fix a Map that holds itself as a key or value. When the other half of that entry contained an object that was referenced more than once, the output could throw when run, or a later entry could get `undefined` in place of that object.
- 30398a0: Fix a Map that holds itself and also contains another Map. The output could add an extra `undefined` entry to the outer Map, because the placeholder entry was written before its value was declared.

## 1.6.11

### Patch Changes

- 1313ebb: Name a typed array's constructor from the array's internal type instead of `value.constructor.name`. An own `constructor` property on a typed array could put arbitrary code into the output of `serialize`, `crossSerialize` and the streaming functions.

## 1.6.10

### Patch Changes

- f94ee0b: Serialize a RegExp whose source contains `<` with the `RegExp` constructor, so a source such as `[</script>]` can no longer close the script element the output is embedded in.

## 1.6.9

### Patch Changes

- 5754cfd: Use TypeScript `private` members in the internal `Stream` class instead of `#` private fields. Builds that target older Node.js versions no longer convert each field access into a helper function call.

## 1.6.8

### Patch Changes

- 5d3eb6b: Reject functions that carry a `then` method as promise values during `fromJSON` and `fromCrossJSON` deserialization, the same as thenable objects.
- 15636e7: Stop reading an iterable at the first error thrown by its `next()` during serialization. An iterator that always threw previously made serialization loop forever.
- 50926b3: Check that an iterator or async iterator's source is a genuine sequence or stream during `fromJSON` deserialization. Previously the check used the type recorded for the source's id, and an id missing from `m` could be reused to pass a plain object as the source.
- 3edc78b: Back the internal `Stream` and `Sequence` types with real classes and check their identity with `instanceof` instead of a marker property. Untrusted input can no longer forge a stream or sequence by copying a `__SEROVAL_STREAM__` or `__SEROVAL_SEQUENCE__` key. A stream or sequence read back through the eval-based `deserialize` is a plain object rather than a class instance, so re-serializing that value no longer detects it as a stream or sequence.
- cdcee3e: Validate that a node's element list is a genuine array during `fromJSON` and `fromCrossJSON` deserialization, rejecting malformed input where the list is replaced by an array-like object.
- e176f92: Validate a sequence node's throw and done indices during `fromJSON` and `fromCrossJSON` deserialization. Each must be an integer from -1 up to the last element index. A malformed index could previously produce an iterator that never finishes.

## 1.6.7

### Patch Changes

- c7520ad: Skip escape replacement when decoding strings without backslashes.
- bbd75e8: Reduce JSON binary decoding time in Node while preserving base64 validation and the browser fallback.
- 772666b: Write decoded binary data directly into its output ArrayBuffer in Node, avoiding a temporary byte buffer and an additional copy.

## 1.6.6

### Patch Changes

- 0233519: Stop pulling async iterators and call their return method when streaming serialization is cancelled.
- 35f14f9: Use native base64 encoding when available. Add opt-in compact ArrayBuffer views and a configurable JSON deserialization base64 limit while preserving the existing defaults.
- 0e4e78d: Reduce the cost of escaping long strings while preserving their serialized representation.
- 7770e48: Drain async iterables and ReadableStreams iteratively to avoid retaining an async call chain for every streamed value.
- ad310d6: Keep stream listeners active when another subscription is removed, and make subscription cleanup idempotent.

## 1.6.5

### Patch Changes

- Validate the backing source of an iterator, async iterator, readable stream, and abort signal during deserialization, and export `isStream`.

## 1.6.4

### Patch Changes

- Validate the buffer source of a typed array or `DataView` during deserialization.

## 1.6.3

### Patch Changes

- fix typed array max length

## 1.6.2

### Patch Changes

- guard thenables

## 1.6.1

### Patch Changes

- f84d457: fix CJS/ESM builds

## 1.6.0

### Minor Changes

- add Temporal support

### Patch Changes

- c9dbda4: Serialized constructors now survive name-preserving bundler transforms (e.g. esbuild `keepNames`, which some platforms apply to hosted code downstream of the app's own build): every nested function in a `toString()`-serialized constructor uses method shorthand, so no bundle-scoped name helper leaks into payloads evaluated in realms that never loaded the bundle.

## 1.5.6

### Patch Changes

- fix depth limit

## 1.5.5

### Patch Changes

- serialization fixes

## 1.5.4

### Patch Changes

- fix internal type map missing in cross context

## 1.5.3

### Patch Changes

- fix deserialization internal type check

## 1.5.2

### Patch Changes

- 56a47ee: fix #74

## 1.5.1

### Patch Changes

- fix depthLimit on streaming mode

## 1.5.0

### Minor Changes

- ac27f21: feat: restricted plugin format
- 1813185: feat: sequence node

## 1.4.2

### Patch Changes

- fix byte lengths

## 1.4.1

### Patch Changes

- 3995cc1: security enhancements

## 1.4.0

### Minor Changes

- aae0bc1: Project restructure
