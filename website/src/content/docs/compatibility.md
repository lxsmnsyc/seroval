---
title: Compatibility
description: Supported types in each mode, feature flags for older runtimes, and package resolution.
type: reference
---

This page lists the types each mode supports, the feature flags for older runtimes, and how the packages resolve.

## Supported types

The modes are:

- **Sync**: `serialize`, `toJSON`, `crossSerialize` and `toCrossJSON`.
- **Async**: `serializeAsync`, `toJSONAsync`, `crossSerializeAsync` and `toCrossJSONAsync`.
- **Streaming**: `crossSerializeStream`, `toCrossJSONStream` and `Serializer`.
- **Binary**: `binary.serialize`. See [Binary mode](./binary-mode.md).

| Type | Sync | Async | Streaming | Binary |
| --- | --- | --- | --- | --- |
| `string`, `boolean`, `null`, `undefined` | ✅ | ✅ | ✅ | ✅ |
| `number`, including `NaN`, `Infinity`, `-Infinity` and `-0` | ✅ | ✅ | ✅ | ✅ |
| `bigint` | ✅ | ✅ | ✅ | ✅ |
| `Array`, including sparse arrays and keys that are not indices | ✅ | ✅ | ✅ | ✅ |
| `Object` and `Object.create(null)` | ✅ | ✅ | ✅ | ✅ |
| Frozen, sealed and non-extensible objects | ✅ | ✅ | ✅ | ✅ |
| `Date` | ✅ | ✅ | ✅ | ✅ |
| Boxed primitives, such as `Object(1)` and `Object('text')` | ✅ | ✅ | ✅ | ✅ |
| `RegExp` | ✅ [^regexp] | ✅ [^regexp] | ✅ [^regexp] | ✅ [^regexp] |
| `Map` and `Set` | ✅ | ✅ | ✅ | ✅ |
| `ArrayBuffer` and `DataView` | ✅ | ✅ | ✅ | ✅ [^limit] |
| `Int8Array`, `Uint8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`, `Int32Array`, `Uint32Array`, `Float32Array`, `Float64Array` | ✅ | ✅ | ✅ | ✅ [^limit] |
| `BigInt64Array` and `BigUint64Array` | ✅ [^bigint] | ✅ [^bigint] | ✅ [^bigint] | ✅ [^bigint] [^limit] |
| `Error`, `EvalError`, `RangeError`, `ReferenceError`, `SyntaxError`, `TypeError` and `URIError` | ✅ [^stack] | ✅ [^stack] | ✅ [^stack] | ✅ [^stack] |
| `AggregateError` | ✅ [^aggregate] | ✅ [^aggregate] | ✅ [^aggregate] | ✅ [^aggregate] |
| `Temporal` types | ✅ [^temporal] | ✅ [^temporal] | ✅ [^temporal] | ✅ [^temporal] |
| `Promise` | ❌ [^promise] | ✅ | ✅ | ✅ |
| Iterables (`Symbol.iterator`) | ✅ | ✅ | ✅ | ✅ |
| Async iterables (`Symbol.asyncIterator`) | ❌ [^asynciterable] | ✅ | ✅ | ✅ |
| `createStream` | ✅ [^ended] | ✅ | ✅ | ✅ |
| `createLiveStream` | ❌ [^live] | ✅ | ✅ | ✅ |
| Well-known symbols | ✅ | ✅ | ✅ | ✅ |
| Shared and cyclic references | ✅ | ✅ | ✅ | ✅ |
| [Isomorphic references](./isomorphic-references.md) | ✅ | ✅ | ✅ | ✅ |

[^regexp]: Requires `Feature.RegExp`, which is on by default. When it is off, a `RegExp` throws `SerovalUnsupportedTypeError`.
[^bigint]: Requires `Feature.BigIntTypedArray`, which is on by default. When it is off, these arrays are sent as iterable plain objects, not as typed arrays.
[^stack]: The `stack` property is sent only while `Feature.ErrorPrototypeStack` is on.
[^aggregate]: Sent as an `Error` when `Feature.AggregateError` is off.
[^temporal]: Requires `Feature.Temporal`, and a runtime that has the `Temporal` global on both sides.
[^promise]: Sync functions cannot wait for promises, so a promise throws a `SerovalParserError` whose cause is a `SerovalUnsupportedTypeError`.
[^limit]: Binary mode rejects typed arrays longer than 1,000,000 elements and a `DataView` longer than 1,000,000 bytes. An `ArrayBuffer` is limited to 1,000,000 bytes by default. Set `maxArrayBufferLength` on `binary.deserialize` to change it.
[^asynciterable]: Sync functions cannot wait for values, so an async iterable throws a `SerovalParserError` whose cause is a `SerovalUnsupportedTypeError`.
[^ended]: Sync functions send a stream that has ended with all its events. A stream that is still open throws a `SerovalParserError` whose cause is a `SerovalUnsupportedTypeError`.
[^live]: Sync functions cannot read a live stream, so it throws a `SerovalParserError` whose cause is a `SerovalUnsupportedTypeError`.

Web types such as `URL`, `Request` and `FormData` are supported through [plugins](./using-plugins.md#seroval-plugins).

## Feature flags

Every function takes a `disabledFeatures` option. It turns features off, so the output runs in older runtimes, or so a receiver rejects types it does not want.

`disabledFeatures` is a bit mask. Combine flags with `|`:

```js
import { Feature, serialize } from 'seroval';

serialize(value, {
  disabledFeatures: Feature.AggregateError | Feature.BigIntTypedArray,
});
```

| Flag | When disabled |
| --- | --- |
| `Feature.AggregateError` | `AggregateError` is sent as an `Error`. |
| `Feature.ErrorPrototypeStack` | The `stack` property of errors is not sent. |
| `Feature.ObjectAssign` | Output assigns properties one by one instead of calling `Object.assign`. |
| `Feature.BigIntTypedArray` | `BigInt64Array` and `BigUint64Array` are sent as iterable plain objects. |
| `Feature.RegExp` | `RegExp` throws when serialized, and is rejected when decoded. |
| `Feature.Temporal` | `Temporal` values throw when serialized, and are rejected when decoded. |
| `Feature.ArrowFunction` | Deprecated. It has no effect. |

All features are on by default. For example, with `ObjectAssign` disabled:

```js
const value = Object.assign(Object.create(null), { x: 1 });

serialize(value);
// Object.assign(Object.create(null),{x:1})

serialize(value, { disabledFeatures: Feature.ObjectAssign });
// (h=>h=(h=Object.create(null),h.x=1,h))()
```

## Versions

seroval does not keep payloads compatible across versions. A minor release can change how a node is encoded in JavaScript, JSON and binary output. Serialize and deserialize with the same seroval version. When a server and a client are deployed separately, deploy them with the same version.

## Runtimes

seroval runs anywhere modern JavaScript runs: Node.js 20 or later, Deno, Bun, browsers and edge runtimes. It has no dependencies.

The JavaScript output reads the source of a few of seroval's functions with `toString()`, so it follows the syntax your build compiled them to. When a compiler drops function source, such as Bun with `--no-compile-function-source`, seroval uses a minified copy of that source from its own build instead. A plugin whose `serialize` returns a function's `toString()` needs its own fallback for that case.

## Package resolution

The `seroval` package has ESM and CommonJS builds, and a `development` build with full error messages. Bundlers pick the right one through the package's export conditions:

- The `development` condition selects the build with full error messages.
- The default selects the production build, which reports errors by code. See [Errors](./errors.md).
- The `browser` condition selects the same build as the default, so there is never a second copy of seroval's classes or reference registry.

The `seroval/read`, `seroval/write`, `seroval/shared` and `seroval/binary` [entry points](./api.md#entry-points) use the same conditions. They load the same files as `seroval`, so mixing entry points does not create a second copy either. TypeScript resolves their types with the `node10`, `node16`, `nodenext` and `bundler` settings of `moduleResolution`.

Resolvers that ignore export conditions, such as older bundlers and some React Native setups, can use the `main` and `module` fields. The base64 encoding of buffers uses `Buffer` when it exists, and portable browser APIs otherwise. Both produce the same output. [Binary mode](./binary-mode.md) does not use base64.

## Related

- [Choosing a mode](./choosing-a-mode.md)
- [Using plugins](./using-plugins.md)
- [API reference](./api.md)
