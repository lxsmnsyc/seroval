---
title: API reference
description: Every export of seroval, with its signature and options.
type: reference
---

## Entry points

`seroval` exports everything on this page. Code that only reads or only writes can import a smaller entry point instead.

| Entry point | Exports |
| --- | --- |
| `seroval` | Everything. |
| `seroval/read` | `fromJSON`, `fromCrossJSON`, `createCrossDeserializer`, `deserialize`, and everything in `seroval/shared`. |
| `seroval/write` | `serialize`, `serializeAsync`, `toJSON`, `toJSONAsync`, `compileJSON`, the cross-reference serializers, `getCrossReferenceHeader`, `Serializer`, and everything in `seroval/shared`. |
| `seroval/shared` | What both sides use: streams, references, `createPlugin`, `Feature`, the errors and the error catalog. |
| `seroval/binary` | The [binary mode](./binary-mode.md) `serialize`, `deserialize`, `createDeserializer` and `createReferenceMap`. `seroval` does not export these. |
| `seroval/validator` | The validators for a plugin's `validate` field (see [Plugin security](./plugin-security.md#validate-every-value)). `seroval` does not export them. |

All entry points load the same files, so a value imported from one is the same value in the others. For example, a framework can read page state in one chunk and serialize server function calls in another:

```js
// Loaded on every page.
import { fromCrossJSON } from 'seroval/read';

// Loaded only when a server function runs.
import { fromJSON } from 'seroval/read';
import { toJSONAsync } from 'seroval/write';
```

The bundler keeps the serializers out of the first chunk. Import the subpaths to get this in every bundler. Some bundlers, such as rolldown, also split the code when both chunks import `seroval`, because its build is split into the same files. Others, such as esbuild, keep the serializers in the first chunk in that case. `seroval/read` makes sure a chunk never pulls in a serializer by mistake.

## Serialize to JavaScript

| Function | Returns | Guide |
| --- | --- | --- |
| `serialize(value, options?)` | `string` | [Serialize to JavaScript](./javascript-output.md) |
| `serializeAsync(value, options?)` | `Promise<string>` | [Serialize to JavaScript](./javascript-output.md#serializeasync) |
| `deserialize(source)` | the value | [Serialize to JavaScript](./javascript-output.md#deserialize) |

Options: `plugins`, `disabledFeatures`, `depthLimit`, `compactArrayBufferViews`.

## JSON

| Function | Returns | Guide |
| --- | --- | --- |
| `toJSON(value, options?)` | `SerovalJSON` | [JSON](./json.md) |
| `toJSONAsync(value, options?)` | `Promise<SerovalJSON>` | [JSON](./json.md) |
| `fromJSON(tree, options?)` | the value | [JSON](./json.md#fromjson-options) |
| `compileJSON(tree, options?)` | `string` | [JSON](./json.md#compilejson) |

`fromJSON` options: `plugins`, `disabledFeatures`, `depthLimit`, `maxBase64Length`. `compileJSON` options: `plugins`.

## Cross-reference

| Function | Returns | Guide |
| --- | --- | --- |
| `crossSerialize(value, options?)` | `string` | [Cross-reference](./cross-reference.md) |
| `crossSerializeAsync(value, options?)` | `Promise<string>` | [Cross-reference](./cross-reference.md) |
| `crossSerializeStream(value, options)` | stop function | [Streaming](./streaming.md) |
| `toCrossJSON(value, options?)` | `SerovalNode` | [Cross-reference](./cross-reference.md) |
| `toCrossJSONAsync(value, options?)` | `Promise<SerovalNode>` | [Cross-reference](./cross-reference.md) |
| `toCrossJSONStream(value, options)` | stop function | [Streaming](./streaming.md#streaming-json) |
| `fromCrossJSON(node, options)` | the value | [Cross-reference](./cross-reference.md#decoding-cross-reference-json) |
| `createCrossDeserializer(options)` | `CrossDeserializer` | [Streaming](./streaming.md#receiving-a-json-stream) |
| `getCrossReferenceHeader(scopeId?)` | `string` | [Cross-reference](./cross-reference.md#declaring-r) |
| `new Serializer(options)` | `Serializer` | [Streaming](./streaming.md#the-serializer-class) |

## Binary mode

Exported from `seroval/binary`. See [Binary mode](./binary-mode.md).

```js
import * as binary from 'seroval/binary';
```

| Function | Returns | Guide |
| --- | --- | --- |
| `binary.serialize(value, options)` | stop function | [Serializing](./binary-mode.md#serializing) |
| `binary.deserialize(options)` | `Promise<{ value, pending }>` | [Deserializing](./binary-mode.md#deserializing) |
| `binary.createDeserializer(options)` | session | [Sharing references](./binary-mode.md#sharing-references-between-payloads) |
| `binary.createReferenceMap()` | `ReferenceMap` | [Sharing references](./binary-mode.md#sharing-references-between-payloads) |

`binary.serialize` options:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `refs` | `Map` | required | Values already sent. Share one `Map` between payloads to send references. |
| `onSerialize(bytes)` | function | required | Receives each `Uint8Array` chunk. May return a promise, which holds back the [live stream](./binary-mode.md#live-streams) event behind the chunk. |
| `onDone()` | function | required | Runs once every promise and stream has settled. |
| `onError(error)` | function | required | Runs when a value fails to serialize. |
| `plugins` | `Plugin[]` | none | Plugins with a `binary` section. |
| `disabledFeatures` | `number` | `0` | `Feature` flags to turn off. |
| `features` | `number` | all features | Features to turn on. Overrides `disabledFeatures`. |
| `depthLimit` | `number` | `64` | Maximum nesting depth. |
| `compactArrayBufferViews` | `boolean` | `false` | Send only the bytes each typed array or `DataView` covers, instead of its whole buffer. |

The stop function cancels every source that is still running and runs plugin cleanups. It does not call `onDone`.

`binary.deserialize` options:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `read()` | function | required | Returns a promise for the next `Uint8Array` chunk, or for `undefined` at the end of the input. |
| `onError(error)` | function | required | Runs when the input is invalid or a value cannot be rebuilt. |
| `refs` | `ReferenceMap` | a new map | From `binary.createReferenceMap()`. Share one between payloads to resolve references. |
| `plugins` | `Plugin[]` | none | Plugins with a `binary` section. |
| `disabledFeatures` | `number` | `0` | `Feature` flags to reject. |
| `features` | `number` | all features | Features to accept. Overrides `disabledFeatures`. |
| `maxArrayBufferLength` | `number` | `1000000` | Largest `ArrayBuffer`, in bytes, that the input may hold. |
| `maxArrayLength` | `number` | `1000000` | Largest array length that the input may hold. |
| `maxSessionRegExpEscapes` | `number` | `1024` | Most Unicode property escapes in the `RegExp` values of all payloads that share `refs`. |
| `signal` | `AbortSignal` | none | Stops decoding when it aborts, and rejects the values still pending with its reason. |

The promise resolves with `{ value, pending }` once the root value is decoded. `pending` counts the promises and streams in the value that have not settled or ended. Promises and streams inside it may still be pending. It rejects if the input is invalid, ends early or `read()` rejects before the root value is ready.

## Streams

| Export | Description | Guide |
| --- | --- | --- |
| `createStream()` | Creates a stream that keeps every value. | [Streams](./streams-and-iterables.md#createstream) |
| `isStream(value)` | Whether a value is a seroval stream. | |
| `createLiveStream(options?)` | Creates a single-reader stream with backpressure. Returns `{ stream, producer }`. | [Live streams](./streams-and-iterables.md#live-streams) |
| `isLiveStream(value)` | Whether a value is a live stream. | |

## References and plugins

| Export | Description | Guide |
| --- | --- | --- |
| `createReference(id, value)` | Sends `value` by its key. | [Isomorphic references](./isomorphic-references.md) |
| `new OpaqueReference(value, replacement?)` | Sends `replacement` instead of `value`. | [OpaqueReference](./isomorphic-references.md#opaquereference) |
| `createPlugin(plugin)` | Defines a plugin, with type inference. Add a `binary` section for binary mode. | [Writing plugins](./writing-plugins.md) |
| `Feature` | Feature flags for `disabledFeatures`. | [Compatibility](./compatibility.md#feature-flags) |
| `Sequence` | The recorded values of an iterable, built by the parsers. Exported only so bundlers can remove it when it is unused. Do not create one, and do not read its fields, which may change in any release. | Internal |

## Errors

| Export | Description | Guide |
| --- | --- | --- |
| `SerovalError` | The base class of every error seroval throws because of the data. | [Errors](./errors.md#fields) |
| `SerovalParserError`, `SerovalSerializationError`, `SerovalDeserializationError` | The wrappers for each step. | [Errors](./errors.md#how-errors-are-wrapped) |
| `SerovalUnsupportedTypeError` and the other error classes | One class per code. | [Error codes](./errors.md#codes) |
| `ERROR_CODES`, `DOCS_ERRORS_URL`, `getProdMessage`, `getCatalogEntry`, `getDevMessage` | The error catalog. | [Reading the catalog](./errors.md#reading-the-catalog) |

## Options

All options in one place. Each function lists the ones it accepts above. Binary mode has [its own options](#binary-mode).

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `plugins` | `Plugin[]` | none | Plugins for extra types. |
| `disabledFeatures` | `number` | `0` | `Feature` flags to turn off, combined with `\|`. |
| `depthLimit` | `number` | `64` | Maximum nesting depth. |
| `compactArrayBufferViews` | `boolean` | `false` | Send only the bytes each typed array covers. |
| `refs` | `Map` | a new `Map` | Values already sent, shared between cross-reference calls. |
| `scopeId` | `string` | none | Writes to `$R[scopeId]` instead of `$R`. |
| `assignSharedRefsOnly` | `boolean` | `false` | `crossSerialize` and `crossSerializeAsync` only. Stores only the values the output reads more than once in `$R`. |
| `maxBase64Length` | `number` | `1000000` | Largest encoded `ArrayBuffer` that JSON decoding accepts. |
| `maxSessionRegExpEscapes` | `number` | `1024` | `fromCrossJSON` and `createCrossDeserializer` only. Most Unicode property escapes in the `RegExp` values of all records that share `refs`. |
| `onSerialize(chunk, initial)` | function | required | Receives each script chunk of a stream. |
| `onParse(node, initial)` | function | required | Receives each JSON node of a stream. |
| `onDone()` | function | none | Runs when a stream finishes. |
| `onError(error)` | function | none | Runs when a stream fails. |

## Types

seroval also exports TypeScript types for the values above, including `SerovalJSON`, `SerovalNode`, `Plugin`, `SerializeOptions`, `SerializeAsyncOptions`, `ToJSONOptions`, `ToJSONAsyncOptions`, `CrossSerializeOptions`, `Stream`, `StreamListener`, `LiveStream`, `LiveStreamProducer`, `LiveStreamConsumer`, `CrossDeserializer`, `PluginWithBinaryMode`, `BinaryPlugin`, `ErrorCode`, `SerovalErrorShape`, `CatalogEntry` and the options type of each function. `seroval/binary` exports the types `SerializeOptions`, `DeserializeOptions` and `ReferenceMap`.

## Related

- [Choosing a mode](./choosing-a-mode.md)
- [Binary mode](./binary-mode.md)
- [Errors](./errors.md)
- [Compatibility](./compatibility.md)
