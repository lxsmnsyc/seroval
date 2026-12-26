# @seroval/transport

## 0.2.1

### Patch Changes

- The frame decoder now joins small chunks as they arrive, so a frame sent in many small chunks takes memory close to its size.

## 0.2.0

### Minor Changes

- f924660: Add `@seroval/transport/binary`, which sends values in seroval's binary mode. `createBinaryWriter` and `createBinaryReader` send the bytes of each value as the data of a message, and support `sharedRefs`. `encodeFrame`, `toWebStream` and `toNodeStream` put those bytes in a frame without JSON. The frame decoder reads both kinds of frames. It needs seroval 1.9 or later.

### Patch Changes

- d0addc1: The documentation moved to https://seroval.pages.dev. The READMEs and the package homepages now link to it. Links to https://seroval.vercel.app redirect there.

## 0.1.5

### Patch Changes

- d19173c: A frame stream releases each chunk's buffer after the chunk has been read. A partial frame used to keep every earlier chunk until a later chunk ended on a frame boundary.

## 0.1.4

### Patch Changes

- 43b843f: The form data plugin imports its validators from `seroval/validator` instead of the `v` export of `seroval/read`.

## 0.1.3

### Patch Changes

- Harden form data decoding in `fromFormData`.

## 0.1.2

### Patch Changes

- Harden value validation in the JSON reader and `fromFormRequest`.

## 0.1.1

### Patch Changes

- b8937eb: The blob and form data plugins of `toFormData` and `fromFormData` now check their fields with plugin validators. A tampered field throws `SerovalPluginValidationError`, as the cause of the `SerovalDeserializationError` that `fromFormData` throws, instead of `SerovalTransportError`.

## 0.1.0

### Minor Changes

- b85f3b9: Add `@seroval/transport`, which sends many streamed values over one connection, such as a `fetch` body, a WebSocket or a `MessagePort`.

  - `createJSONWriter` sends each value under a key as messages, and `createJSONReader` reads them back with `get(key)`. `createJSWriter` and `createJSReader` send code that the reader runs with `eval`.
  - `toJSONStream` and `fromJSONStream` send a single value.
  - `@seroval/transport/web` exports `toWebStream`, which turns the messages into a `ReadableStream<Uint8Array>` of length-prefixed frames, and `fromWebStream`, which reads them back. `toResponse` and `fromResponse` do the same with a `Response`. `@seroval/transport` does not export them.
  - `@seroval/transport/web` also exports `toFormData` and `fromFormData`, which encode a value as form data with each file and blob in a part of its own, without `seroval-plugins/web`. `toFormRequest` and `fromFormRequest` do the same with a `Request`.
  - Each value has its own references by default, which are freed when it is done. `sharedRefs` shares them across values.
  - `send` can return a promise to hold back the next message. Either side can cancel one value, and the reader fails what still waits when it ends.
  - `reader.settled(key)` resolves once everything in a value settled. The reader frees a key once it settled and both `get` and `settled` were called for it, and `reader.cancel(key)` frees one sooner. `maxKeys` caps the keys the writer can send before the app requests them.
  - The `signal` option closes a writer when it aborts.
  - `@seroval/transport/node` exports `toNodeStream` and `fromNodeStream`, which do the same with a Node `Readable`.
  - `@seroval/transport/frame` exports `encodeFrame` and `createFrameDecoder`, for other connections that carry bytes.
