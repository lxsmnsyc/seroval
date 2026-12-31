---
title: Binary format
description: The wire format of binary mode, with every node type, its byte layout and the rules the decoder checks.
type: reference
---

This page describes the bytes that [`binary.serialize`](./binary-mode.md) writes and `binary.deserialize` reads. You only need it to write your own encoder or decoder, or to debug a payload.

## Overview

### Data types

The field tables below use these types:

| Type | Size | Description |
| --- | --- | --- |
| `byte` | 1 byte | An 8-bit unsigned value. |
| `int` | 4 bytes | A 32-bit signed integer. |
| `uint` | 4 bytes | A 32-bit unsigned integer. |
| `number` | 8 bytes | A `number`, as a 64-bit float. |
| `id` | 4 bytes | A `uint` that declares a new value. |
| `ref` | 4 bytes | A `uint` that holds an `id` declared earlier, and stands for that value. |
| `bytes` | any | A run of bytes whose length is given by an earlier field. |

`int`, `uint` and `number` use the byte order declared in the [`Preamble`](#preamble). The serializer uses the byte order of its platform.

Every node starts with a type `byte`, followed by the fields of that type. Offsets in the field tables count from the type byte, which is at offset 0. A `ref` field names the node types it accepts, such as `ref` to `String`. A `ref` with no type accepts any value.

### Structure

A payload is a stream of nodes, not a single tree:

- The serializer always sends the `Preamble` first.
- Each node declares a value with an `id`, or acts on values declared earlier, such as `ObjectAssign` or `PromiseSuccess`.
- A value's node is always sent before any node that refers to it, so a `ref` never points forward.
- Ids are numbered in the order values are visited, so they do not always grow in the order nodes are sent. For example, an `Error` gets its id before its message, but its node comes after the message's `String` node.
- A value that appears more than once is sent once, and later uses refer to its id. This includes strings and numbers.
- A container is sent as a declaration node, such as `Object`, `Array` or `Map`, then the nodes for its contents, then one `Pending` node. Because a container's id exists before its contents are sent, its contents can refer back to it. This is how cycles work.
- The `Root` node names the top-level value. It is sent once the synchronous part of the value is written.
- Nodes for asynchronous values, such as `PromiseSuccess`, `StreamNext` and the values they carry, can follow the `Root` as those values settle.

### Chunks

The serializer sends the nodes in chunks. The first chunk holds everything up to the `Root`. Each settled promise and each stream event is one more chunk. A decoder must not rely on chunk boundaries: a node can be split across chunks, and a chunk can hold many nodes.

### A first payload

These are the bytes for `{ a: 1 }` on a little-endian platform. They show the whole life of a container: declare it, send its contents, assign them, close it with `Pending`, then name it as the root.

```text
00 01
12 01 00 00 00
04 02 00 00 00 01 00 00 00 61
03 03 00 00 00 00 00 00 00 00 00 F0 3F
07 01 00 00 00 02 00 00 00 03 00 00 00
26 01 00 00 00 01 00 00 00
01 01 00 00 00
```

| Bytes | Node | Meaning |
| --- | --- | --- |
| `00` `01` | `Preamble` | Little endian. |
| `12` `01 00 00 00` | `Object` | Id `1` is `{}`. |
| `04` `02 00 00 00` `01 00 00 00` `61` | `String` | Id `2` is the key `"a"`, 1 UTF-8 byte. |
| `03` `03 00 00 00` `00 00 00 00 00 00 F0 3F` | `Number` | Id `3` is the value `1`. |
| `07` `01 00 00 00` `02 00 00 00` `03 00 00 00` | `ObjectAssign` | Sets key id `2` of id `1` to id `3`. |
| `26` `01 00 00 00` `01 00 00 00` | `Pending` | Id `1` received `1` assignment. |
| `01` `01 00 00 00` | `Root` | The root is id `1`. |

The key and the value are sent as their own nodes before the `ObjectAssign` that refers to them, because a `ref` never points forward. The object is extensible, so no `ObjectFlag` node follows. More payloads are in [Examples](#examples).

## Node types

Type bytes are shown in decimal and in hexadecimal, as they appear in a dump. Size is the size of the whole node, type byte included.

| Dec | Hex | Node | Group | Size |
| --- | --- | --- | --- | --- |
| 0 | `00` | [`Preamble`](#preamble) | [Control](#control) | 2 |
| 1 | `01` | [`Root`](#root) | [Control](#control) | 5 |
| 2 | `02` | [`Constant`](#constant) | [Primitives](#primitives) | 6 |
| 3 | `03` | [`Number`](#number) | [Primitives](#primitives) | 13 |
| 4 | `04` | [`String`](#string) | [Primitives](#primitives) | 9 + length |
| 5 | `05` | [`BigInt`](#bigint) | [Primitives](#primitives) | 9 + length |
| 6 | `06` | [`WKSymbol`](#wksymbol) | [Primitives](#primitives) | 6 |
| 7 | `07` | [`ObjectAssign`](#objectassign) | [Objects](#objects) | 13 |
| 8 | `08` | [`ArrayAssign`](#arrayassign) | [Collections](#collections) | 13 |
| 9 | `09` | [`ObjectFlag`](#objectflag) | [Control](#control) | 6 |
| 10 | `0A` | [`Array`](#array) | [Collections](#collections) | 9 |
| 11 | `0B` | [`Stream`](#stream) | [Async](#async) | 6 |
| 12 | `0C` | [`StreamNext`](#streamnext) | [Async](#async) | 9 |
| 13 | `0D` | [`StreamThrow`](#streamthrow) | [Async](#async) | 9 |
| 14 | `0E` | [`StreamReturn`](#streamreturn) | [Async](#async) | 9 |
| 15 | `0F` | [`Sequence`](#sequence) | [Iteration](#iteration) | 13 |
| 16 | `10` | [`SequencePush`](#sequencepush) | [Iteration](#iteration) | 9 |
| 17 | `11` | [`Plugin`](#plugin) | [Extension](#extension) | 13 |
| 18 | `12` | [`Object`](#object) | [Objects](#objects) | 5 |
| 19 | `13` | [`NullConstructor`](#nullconstructor) | [Objects](#objects) | 5 |
| 20 | `14` | [`Date`](#date) | [Primitives](#primitives) | 13 |
| 21 | `15` | [`Error`](#error) | [Objects](#objects) | 10 |
| 22 | `16` | [`Boxed`](#boxed) | [Objects](#objects) | 9 |
| 23 | `17` | [`ArrayBuffer`](#arraybuffer) | [Binary data](#binary-data) | 9 + length |
| 24 | `18` | [`TypedArray`](#typedarray) | [Binary data](#binary-data) | 18 |
| 25 | `19` | [`BigIntTypedArray`](#biginttypedarray) | [Binary data](#binary-data) | 18 |
| 26 | `1A` | [`DataView`](#dataview) | [Binary data](#binary-data) | 17 |
| 27 | `1B` | [`Map`](#map) | [Collections](#collections) | 5 |
| 28 | `1C` | [`MapSet`](#mapset) | [Collections](#collections) | 13 |
| 29 | `1D` | [`Set`](#set) | [Collections](#collections) | 5 |
| 30 | `1E` | [`SetAdd`](#setadd) | [Collections](#collections) | 9 |
| 31 | `1F` | [`Promise`](#promise) | [Async](#async) | 5 |
| 32 | `20` | [`PromiseSuccess`](#promisesuccess) | [Async](#async) | 9 |
| 33 | `21` | [`PromiseFailure`](#promisefailure) | [Async](#async) | 9 |
| 34 | `22` | [`RegExp`](#regexp) | [Primitives](#primitives) | 13 |
| 35 | `23` | [`AggregateError`](#aggregateerror) | [Objects](#objects) | 9 |
| 36 | `24` | [`Iterator`](#iterator) | [Iteration](#iteration) | 9 |
| 37 | `25` | [`AsyncIterator`](#asynciterator) | [Iteration](#iteration) | 9 |
| 38 | `26` | [`Pending`](#pending) | [Control](#control) | 9 |
| 39 | `27` | [`Temporal`](#temporal) | [Primitives](#primitives) | 10 |
| 40 | `28` | [`Reference`](#reference) | [Primitives](#primitives) | 9 |

A container is a value that receives assignments: `Object`, `NullConstructor`, `Error`, `AggregateError`, `Array`, `Map`, `Set` and `Sequence`.

## Control

Nodes that frame the payload and close containers. They declare no value.

### Preamble

Type `0` (`00`). 2 bytes. Always the first node.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `0` |
| 1 | endianness | `byte` | `1` for little endian, `2` for big endian. |

Tells the decoder the byte order of every `int`, `uint` and `number` field that follows.

**Rules:** any other byte order value is malformed.

### Root

Type `1` (`01`). 5 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `1` |
| 1 | value | `ref` | The top-level value. |

Names the top-level value. The decoder resolves its result with this value once every container in it is complete.

**Rules:** a payload has exactly one `Root`, sent after the node of the value it names.

### Pending

Type `38` (`26`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `38` |
| 1 | target | `ref` to a container | The container to close. |
| 5 | amount | `uint` | The number of assignments the container received. |

Closes a container. The decoder uses `amount` to know when the container is complete.

**Sent:** after the container's last assignment. Every container gets exactly one `Pending` node, even with no assignments.

**Rules:** `amount` must equal the assignments received. An assignment after the `Pending` node, or a second `Pending` node, is malformed.

### ObjectFlag

Type `9` (`09`). 6 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `9` |
| 1 | target | `ref` to `Object`, `NullConstructor`, `Array`, `Map` or `Set` | The value to change. |
| 5 | flag | `byte` | See below. |

Changes how `target` can be modified:

| Byte | Effect |
| --- | --- |
| `0` | None. |
| `1` | `Object.preventExtensions` |
| `2` | `Object.seal` |
| `3` | `Object.freeze` |

**Sent:** only for a target that is not extensible, right after the target's `Pending` node.

**Decoded:** the flag is applied once the target is complete, before the target is handed over. The decoder therefore treats a container as closed only when it reads the node after its `Pending` node. Flag `0` is accepted and leaves the target unchanged.

**Rules:** a flag above `3` is malformed. So is an `ObjectFlag` that does not directly follow its target's `Pending` node.

## Primitives

Nodes that declare a complete value in one node. None of them receives assignments.

### Constant

Type `2` (`02`). 6 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `2` |
| 1 | id | `id` | The new value. |
| 5 | constant | `byte` | See below. |

A value that needs no data:

| Byte | Value |
| --- | --- |
| `0` | `null` |
| `1` | `undefined` |
| `2` | `true` |
| `3` | `false` |
| `4` | `-0` |
| `5` | `Infinity` |
| `6` | `-Infinity` |
| `7` | `NaN` |

### Number

Type `3` (`03`). 13 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `3` |
| 1 | id | `id` | The new value. |
| 5 | value | `number` | The number. |

A finite number. `-0`, `NaN`, `Infinity` and `-Infinity` are sent as [`Constant`](#constant) nodes instead.

### String

Type `4` (`04`). 9 bytes plus the string's bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `4` |
| 1 | id | `id` | The new value. |
| 5 | length | `uint` | The encoding bit and the byte count. See below. |
| 9 | data | `bytes` | The string. |

The top bit of `length` picks the encoding, and the other 31 bits are the number of bytes in `data`:

- `0`: UTF-8.
- `1`: UTF-16 code units, 2 bytes each, in the byte order of the `Preamble`. UTF-8 cannot hold a lone surrogate, so the serializer only uses this for a string that has one.

**Rules:** a UTF-16 string has an even number of bytes.

### BigInt

Type `5` (`05`). 9 bytes plus the value's bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `5` |
| 1 | id | `id` | The new value. |
| 5 | length | `uint` | The sign bit and the byte count. See below. |
| 9 | data | `bytes` | The absolute value, most significant byte first. |

A `bigint`. The top bit of `length` is `1` for a negative value, and the other 31 bits are the number of bytes in `data`. The serializer sends `0n` with no bytes and no leading zero bytes. The decoder also accepts leading zero bytes, and a negative zero, which decodes to `0n`.

### WKSymbol

Type `6` (`06`). 6 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `6` |
| 1 | id | `id` | The new value. |
| 5 | symbol | `byte` | See below. |

A well-known symbol:

| Byte | Symbol |
| --- | --- |
| `0` | `Symbol.asyncIterator` |
| `1` | `Symbol.hasInstance` |
| `2` | `Symbol.isConcatSpreadable` |
| `3` | `Symbol.iterator` |
| `4` | `Symbol.match` |
| `5` | `Symbol.matchAll` |
| `6` | `Symbol.replace` |
| `7` | `Symbol.search` |
| `8` | `Symbol.species` |
| `9` | `Symbol.split` |
| `10` | `Symbol.toPrimitive` |
| `11` | `Symbol.toStringTag` |
| `12` | `Symbol.unscopables` |

### Date

Type `20` (`14`). 13 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `20` |
| 1 | id | `id` | The new value. |
| 5 | timestamp | `number` | Milliseconds since the Unix epoch, from `getTime()`. |

A `Date`. An invalid date has a `NaN` timestamp.

### RegExp

Type `34` (`22`). 13 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `34` |
| 1 | id | `id` | The new value. |
| 5 | pattern | `ref` to `String` | The `source`. |
| 9 | flags | `ref` to `String` | The `flags`. |

A `RegExp`. It requires `Feature.RegExp`. See [Compatibility](./compatibility.md#feature-flags).

**Rules:** the node is only accepted when `Feature.RegExp` is enabled. A pattern has at most 20,000 characters. In `u` or `v` mode, the engine builds each Unicode property escape (`\p{...}` or `\P{...}`) eagerly. So the `RegExp` nodes of a payload hold at most 32 of them, and those of all payloads that share references hold at most `maxSessionRegExpEscapes`, 1,024 by default. An escape that starts with `\p{RGI_Emoji` counts as 16.

### Temporal

Type `39` (`27`). 10 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `39` |
| 1 | id | `id` | The new value. |
| 5 | temporal-type | `byte` | See below. |
| 6 | iso | `ref` to `String` | The value's `toString()`. |

A `Temporal` value, rebuilt with the `from` method of its type:

| Byte | Type |
| --- | --- |
| `0` | `Temporal.Instant` |
| `1` | `Temporal.Duration` |
| `2` | `Temporal.PlainDate` |
| `3` | `Temporal.PlainDateTime` |
| `4` | `Temporal.PlainMonthDay` |
| `5` | `Temporal.PlainTime` |
| `6` | `Temporal.PlainYearMonth` |
| `7` | `Temporal.ZonedDateTime` |

**Rules:** the node is only accepted when `Feature.Temporal` is enabled and the `Temporal` global exists on the receiving side.

### Reference

Type `40` (`28`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `40` |
| 1 | id | `id` | The new value. |
| 5 | key | `ref` to `String` | The key the value was registered under. |

A value registered with [`createReference`](./isomorphic-references.md). Only its key is sent.

**Rules:** the receiver must have a value registered under the same key, or the payload is rejected with `SerovalMissingReferenceForIdError`. The registered value has no `then` method, unless it is a native `Promise`.

## Objects

Objects and errors. `Object`, `NullConstructor`, `Error` and `AggregateError` are containers: `ObjectAssign` nodes set their properties, then a `Pending` node closes them.

### Object

Type `18` (`12`). 5 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `18` |
| 1 | id | `id` | The new value. |

Declares a plain object, `{}`. If it is frozen, sealed or not extensible, an `ObjectFlag` node follows its `Pending` node.

A plain object with a `Symbol.iterator` or `Symbol.asyncIterator` method is sent as an `Object`, with an [`Iterator`](#iterator) or [`AsyncIterator`](#asynciterator) value for that key. Other iterable objects, such as generators and class instances, are sent the same way as a [`NullConstructor`](#nullconstructor).

### NullConstructor

Type `19` (`13`). 5 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `19` |
| 1 | id | `id` | The new value. |

Declares an object with no prototype, `Object.create(null)`. It works like `Object`.

### ObjectAssign

Type `7` (`07`). 13 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `7` |
| 1 | target | `ref` to `Object`, `NullConstructor`, `Error`, `AggregateError` or `Array` | The object to change. |
| 5 | key | `ref` to `String` or `WKSymbol` | The property key. |
| 9 | value | `ref` | The property value. |

Sets the property `key` of `target` to `value`.

**Sent:** after the nodes of `key` and `value`, before the target's `Pending` node. The serializer only sends four symbol keys: `Symbol.iterator`, `Symbol.asyncIterator`, `Symbol.isConcatSpreadable` and `Symbol.toStringTag`.

**Rules:** when `target` is an `Array`, `key` is a `String` that is not an array index or `length`.

**Rules:** when `key` is `then`, `value` is not a function.

**Decoded:** see [Property keys](#property-keys) for how keys are applied.

### Error

Type `21` (`15`). 10 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `21` |
| 1 | id | `id` | The new value. |
| 5 | constructor | `byte` | See below. |
| 6 | message | `ref` to `String` | The `message`. |

An error with the given constructor and message:

| Byte | Constructor |
| --- | --- |
| `0` | `Error` |
| `1` | `EvalError` |
| `2` | `RangeError` |
| `3` | `ReferenceError` |
| `4` | `SyntaxError` |
| `5` | `TypeError` |
| `6` | `URIError` |

Other properties follow as `ObjectAssign` nodes, then a `Pending` node. These include `stack` when `Feature.ErrorPrototypeStack` is on, `name` when it differs from the constructor's name, and every other own property.

### AggregateError

Type `35` (`23`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `35` |
| 1 | id | `id` | The new value. |
| 5 | message | `ref` to `String` | The `message`. |

An `AggregateError`. Its `errors` array and any other properties follow as `ObjectAssign` nodes, then a `Pending` node, as for [`Error`](#error).

It requires `Feature.AggregateError`. Without it, the serializer sends an `AggregateError` as an `Error` node.

### Boxed

Type `22` (`16`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `22` |
| 1 | id | `id` | The new value. |
| 5 | value | `ref` | The primitive. |

A boxed primitive, such as `Object(1)` or `Object('text')`, built with `Object(value)`.

**Rules:** `value` refers to a boolean, number, string or bigint. The decoder rejects any other value, because `Object()` returns an object or function unchanged.

## Collections

Arrays, maps and sets. Each is declared empty, filled by its own assignment node, then closed by a `Pending` node.

### Array

Type `10` (`0A`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `10` |
| 1 | id | `id` | The new value. |
| 5 | length | `uint` | The array's `length`. |

Declares an array of `length` elements. `ArrayAssign` nodes set its elements. A hole in a sparse array is never assigned, so `length` can be larger than the number of `ArrayAssign` nodes. Own enumerable keys that are not indices, such as the `index` and `input` of a `RegExp.prototype.exec` result, follow as [`ObjectAssign`](#objectassign) nodes, before the array's `Pending` node.

**Rules:** `length` is at most `maxArrayLength`, 1,000,000 by default. The holes of all the arrays in a payload together number at most `maxArrayLength`, and at most 64 more than the bytes the payload has sent when each array's `Pending` node is read.

### ArrayAssign

Type `8` (`08`). 13 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `8` |
| 1 | target | `ref` to `Array` | The array to change. |
| 5 | index | `uint` | The element index. |
| 9 | value | `ref` | The element. |

Sets the element at `index` of `target` to `value`.

**Sent:** after the `Array` node and the node of `value`, before the array's `Pending` node.

**Rules:** `index` is below the array's `length`.

### Map

Type `27` (`1B`). 5 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `27` |
| 1 | id | `id` | The new value. |

Declares an empty `Map`. `MapSet` nodes add its entries in insertion order. If it is frozen, sealed or not extensible, an `ObjectFlag` node follows its `Pending` node.

### MapSet

Type `28` (`1C`). 13 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `28` |
| 1 | target | `ref` to `Map` | The map to change. |
| 5 | key | `ref` | The entry key. |
| 9 | value | `ref` | The entry value. |

Sets `key` to `value` in `target`.

**Sent:** after the `Map` node and the nodes of `key` and `value`, before the map's `Pending` node.

### Set

Type `29` (`1D`). 5 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `29` |
| 1 | id | `id` | The new value. |

Declares an empty `Set`. `SetAdd` nodes add its values in insertion order. If it is frozen, sealed or not extensible, an `ObjectFlag` node follows its `Pending` node.

### SetAdd

Type `30` (`1E`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `30` |
| 1 | target | `ref` to `Set` | The set to change. |
| 5 | value | `ref` | The value to add. |

Adds `value` to `target`.

**Sent:** after the `Set` node and the node of `value`, before the set's `Pending` node.

## Iteration

Nodes for `Symbol.iterator` and `Symbol.asyncIterator` methods. A sync iterable is sent as the values it yielded, in a `Sequence`. An async iterable is sent as a `Stream`.

### Sequence

Type `15` (`0F`). 13 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `15` |
| 1 | id | `id` | The new value. |
| 5 | throws-at | `int` | The index of the value the iterator threw, or `-1`. |
| 9 | done-at | `int` | The index of the value the iterator returned with, or `-1`. |

Declares the values an iterable yielded when it was serialized. `SequencePush` nodes add the values, then a `Pending` node gives their count. At most one of `throws-at` and `done-at` is not `-1`.

**Rules:** both indices are between `-1` and the count minus 1, and the count equals the number of `SequencePush` nodes. The decoder rejects a sequence that breaks either rule, because its iterator would never finish.

### SequencePush

Type `16` (`10`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `16` |
| 1 | target | `ref` to `Sequence` | The sequence to change. |
| 5 | value | `ref` | The next value. |

Adds `value` to `target`.

**Sent:** after the `Sequence` node and the node of `value`, before the sequence's `Pending` node.

### Iterator

Type `36` (`24`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `36` |
| 1 | id | `id` | The new value. |
| 5 | sequence | `ref` to `Sequence` | The values to yield. |

A `Symbol.iterator` method that yields the values of `sequence`.

**Rules:** the `Sequence` already has its `Pending` node.

### AsyncIterator

Type `37` (`25`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `37` |
| 1 | id | `id` | The new value. |
| 5 | stream | `ref` to `Stream` | The values to yield. |

A `Symbol.asyncIterator` method that yields the values of `stream`.

## Async

Promises and streams. They are declared before the `Root`, and the nodes that settle them often come after it, one chunk per event.

### Promise

Type `31` (`1F`). 5 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `31` |
| 1 | id | `id` | The new value. |

Declares a pending promise. One `PromiseSuccess` or `PromiseFailure` node settles it later.

### PromiseSuccess

Type `32` (`20`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `32` |
| 1 | target | `ref` to `Promise` | The promise to settle. |
| 5 | value | `ref` | The fulfillment value. |

Resolves `target` with `value`. The decoder waits until every container in `value` is complete before it resolves the promise.

**Rules:** a promise gets at most one `PromiseSuccess` or `PromiseFailure`. `value` is not a `Promise` or any other value with a `then` method.

### PromiseFailure

Type `33` (`21`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `33` |
| 1 | target | `ref` to `Promise` | The promise to settle. |
| 5 | value | `ref` | The rejection reason. |

Rejects `target` with `value`.

**Rules:** a promise gets at most one `PromiseSuccess` or `PromiseFailure`.

### Stream

Type `11` (`0B`). 6 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `11` |
| 1 | id | `id` | The new value. |
| 5 | live | `byte` | `1` for a live stream, `0` otherwise. |

Declares a stream that receives values over time, through `StreamNext`, `StreamThrow` and `StreamReturn` nodes.

`live` is `1` for a [live stream](./streams-and-iterables.md#live-streams) and `0` for a stream from `createStream` or an async iterable. A live stream is decoded as a stream that keeps its values only until the first listener subscribes. After that, it passes values on without storing them, and a second listener throws.

**Rules:** `live` is `0` or `1`.

### StreamNext

Type `12` (`0C`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `12` |
| 1 | target | `ref` to `Stream` | The stream. |
| 5 | value | `ref` | The next value. |

Sends `value` as the next value of `target`. A stream can receive any number of these.

**Decoded:** the event is sent once every container in `value` is complete. Later events of the stream wait behind it. `StreamThrow` and `StreamReturn` work the same way.

### StreamThrow

Type `13` (`0D`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `13` |
| 1 | target | `ref` to `Stream` | The stream. |
| 5 | value | `ref` | The error. |

Ends `target` with the error `value`.

**Rules:** no more nodes for that stream follow.

### StreamReturn

Type `14` (`0E`). 9 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `14` |
| 1 | target | `ref` to `Stream` | The stream. |
| 5 | value | `ref` | The final value. |

Ends `target` with the final value `value`.

**Rules:** no more nodes for that stream follow.

## Binary data

An `ArrayBuffer` carries the bytes. Views refer to it by its id instead of repeating them, so views over the same buffer still share it after decoding.

### ArrayBuffer

Type `23` (`17`). 9 bytes plus the buffer's bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `23` |
| 1 | id | `id` | The new value. |
| 5 | length | `uint` | The byte count. |
| 9 | data | `bytes` | The buffer's contents. |

**Rules:** `length` is at most `maxArrayBufferLength`, 1,000,000 by default.

### TypedArray

Type `24` (`18`). 18 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `24` |
| 1 | id | `id` | The new value. |
| 5 | constructor | `byte` | See below. |
| 6 | buffer | `ref` to `ArrayBuffer` | The backing buffer. |
| 10 | offset | `uint` | The start, in bytes. |
| 14 | length | `uint` | The length, in elements. |

A typed array over `buffer`:

| Byte | Constructor |
| --- | --- |
| `1` | `Int8Array` |
| `2` | `Int16Array` |
| `3` | `Int32Array` |
| `4` | `Uint8Array` |
| `5` | `Uint16Array` |
| `6` | `Uint32Array` |
| `7` | `Uint8ClampedArray` |
| `8` | `Float32Array` |
| `9` | `Float64Array` |

**Sent:** with the whole backing buffer, or with `compactArrayBufferViews`, a copy of the view's bytes at `offset` 0. The serializer rejects a typed array longer than 1,000,000 elements.

**Rules:** the view fits inside `buffer`, and has at most 1,000,000 elements.

### BigIntTypedArray

Type `25` (`19`). 18 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `25` |
| 1 | id | `id` | The new value. |
| 5 | constructor | `byte` | See below. |
| 6 | buffer | `ref` to `ArrayBuffer` | The backing buffer. |
| 10 | offset | `uint` | The start, in bytes. |
| 14 | length | `uint` | The length, in elements. |

The `bigint` version of `TypedArray`:

| Byte | Constructor |
| --- | --- |
| `1` | `BigInt64Array` |
| `2` | `BigUint64Array` |

It requires `Feature.BigIntTypedArray`. Without it, the serializer does not use this node, and sends the array as an iterable object with no prototype, as the other modes do.

**Rules:** as for [`TypedArray`](#typedarray).

### DataView

Type `26` (`1A`). 17 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `26` |
| 1 | id | `id` | The new value. |
| 5 | buffer | `ref` to `ArrayBuffer` | The backing buffer. |
| 9 | offset | `uint` | The start, in bytes. |
| 13 | length | `uint` | The length, in bytes. |

A `DataView` over `buffer`. The serializer rejects a `DataView` longer than 1,000,000 bytes.

**Rules:** the view fits inside `buffer`, and has at most 1,000,000 bytes.

## Extension

### Plugin

Type `17` (`11`). 13 bytes.

| Offset | Field | Type | Description |
| --- | --- | --- | --- |
| 0 | type | `byte` | `17` |
| 1 | id | `id` | The new value. |
| 5 | tag | `ref` to `String` | The plugin's tag. |
| 9 | data | `ref` | What the plugin's `binary.serialize` returned. |

A value built by a plugin. `data` can be any value, not only an object.

**Sent:** after the nodes of `tag` and `data`.

**Rules:** what `binary.deserialize` returns has no `then` method, unless it is a native `Promise`.

**Decoded:** the decoder waits until every container in `data` is complete, then passes it to the `binary.deserialize` of the plugin with the same tag. The value is available once that function returns, or once the promise it returns resolves.

## Validation

The decoder treats its input as untrusted. Each node's own limits are listed under **Rules** in its entry. On top of those, the decoder rejects a payload that breaks any of these rules:

- The type byte of each node is a known node type.
- An `id` is declared once.
- An `id` is below 2^20 plus four times the number of ids declared before it, counting earlier payloads that share the reference map. The serializer counts ids up from 1, so its output stays far below this bound.
- A `ref` to a value is below the same bound.
- A `ref` points to an `id` that was already declared, with a node type that the referencing node accepts.
- Every enumerated byte has a known value. This covers the byte order, constants, symbols, error constructors, typed array constructors, `Temporal` types and `ObjectFlag` flags. The `Stream` live byte is `0` or `1`.
- A container gets no assignments after its `Pending` node, only one `Pending` node, and exactly as many assignments as its `Pending` amount.
- The `data` of a `Plugin` is complete when the plugin gets it: every `id` in it is declared, and every container in it has its `Pending` node.
- When the input ends:
  - no node is cut off,
  - the `Root` has been read,
  - every container has its `Pending` node and all its assignments,
  - every `Promise` and `Stream` has settled.
- No decoded value has a `then` method, other than a native `Promise`. `await` would call it.

When a payload is rejected:

- The error goes to `onError`.
- The returned promise is rejected, if it has not resolved yet.
- Unsettled promises are rejected, and open streams are thrown into.

Some errors are reported through `onError` without rejecting the payload. An assignment that cannot be applied is skipped, and decoding continues. For example, its value refers to an id with no value, comes from a plugin that failed, or is a function under the key `then`.

### Property keys

The decoder also guards the keys of `ObjectAssign` nodes:

- A key is a `String` or a `WKSymbol`.
- A symbol key is only applied for `Symbol.iterator`, `Symbol.asyncIterator`, `Symbol.isConcatSpreadable` and `Symbol.toStringTag`. Other symbol keys are ignored.
- The value under `Symbol.iterator` is an `Iterator`, and the value under `Symbol.asyncIterator` is an `AsyncIterator`. Neither node is a value under any other key.
- The keys `__proto__`, `constructor`, `prototype`, `__defineGetter__`, `__defineSetter__`, `__lookupGetter__` and `__lookupSetter__` are defined as own properties instead of assigned.

## Examples

Each example shows the bytes in hexadecimal for a little-endian payload, so the `Preamble` is `00 01`. A `uint` takes 4 bytes and a `number` 8 bytes. The first payload, `{ a: 1 }`, is in the [Overview](#a-first-payload).

### null

```text
00 01   02 01 00 00 00 00   01 01 00 00 00
```

| Bytes | Node | Meaning |
| --- | --- | --- |
| `00` `01` | `Preamble` | Little endian. |
| `02` `01 00 00 00` `00` | `Constant` | Id `1` is `null`. |
| `01` `01 00 00 00` | `Root` | The root is id `1`. |

### 42

```text
00 01   03 01 00 00 00 00 00 00 00 00 00 45 40   01 01 00 00 00
```

| Bytes | Node | Meaning |
| --- | --- | --- |
| `00` `01` | `Preamble` | Little endian. |
| `03` `01 00 00 00` `00 00 00 00 00 00 45 40` | `Number` | Id `1` is `42`, as a little-endian float. |
| `01` `01 00 00 00` | `Root` | The root is id `1`. |

### "hi"

```text
00 01   04 01 00 00 00 02 00 00 00 68 69   01 01 00 00 00
```

| Bytes | Node | Meaning |
| --- | --- | --- |
| `00` `01` | `Preamble` | Little endian. |
| `04` `01 00 00 00` `02 00 00 00` `68 69` | `String` | Id `1` is the 2 UTF-8 bytes of `"hi"`. |
| `01` `01 00 00 00` | `Root` | The root is id `1`. |

### A repeated value

`['x', 'x']`: the second element refers to the same `String` node as the first.

```text
00 01
0A 01 00 00 00 02 00 00 00
04 02 00 00 00 01 00 00 00 78
08 01 00 00 00 00 00 00 00 02 00 00 00
08 01 00 00 00 01 00 00 00 02 00 00 00
26 01 00 00 00 02 00 00 00
01 01 00 00 00
```

| Bytes | Node | Meaning |
| --- | --- | --- |
| `00` `01` | `Preamble` | Little endian. |
| `0A` `01 00 00 00` `02 00 00 00` | `Array` | Id `1` is an array of length `2`. |
| `04` `02 00 00 00` `01 00 00 00` `78` | `String` | Id `2` is `"x"`. |
| `08` `01 00 00 00` `00 00 00 00` `02 00 00 00` | `ArrayAssign` | Element `0` of id `1` is id `2`. |
| `08` `01 00 00 00` `01 00 00 00` `02 00 00 00` | `ArrayAssign` | Element `1` of id `1` is id `2` again. |
| `26` `01 00 00 00` `02 00 00 00` | `Pending` | Id `1` received `2` assignments. |
| `01` `01 00 00 00` | `Root` | The root is id `1`. |

### A cycle

`a` where `a.self = a`: the object's id exists before its `Pending` node, so its own assignment can refer to it.

```text
00 01
12 01 00 00 00
04 02 00 00 00 04 00 00 00 73 65 6C 66
07 01 00 00 00 02 00 00 00 01 00 00 00
26 01 00 00 00 01 00 00 00
01 01 00 00 00
```

| Bytes | Node | Meaning |
| --- | --- | --- |
| `00` `01` | `Preamble` | Little endian. |
| `12` `01 00 00 00` | `Object` | Id `1` is `{}`. |
| `04` `02 00 00 00` `04 00 00 00` `73 65 6C 66` | `String` | Id `2` is the key `"self"`. |
| `07` `01 00 00 00` `02 00 00 00` `01 00 00 00` | `ObjectAssign` | Sets key id `2` of id `1` to id `1`. |
| `26` `01 00 00 00` `01 00 00 00` | `Pending` | Id `1` received `1` assignment. |
| `01` `01 00 00 00` | `Root` | The root is id `1`. |

### A frozen object

`Object.freeze({})`: the `ObjectFlag` node follows the `Pending` node.

```text
00 01   12 01 00 00 00   26 01 00 00 00 00 00 00 00   09 01 00 00 00 03   01 01 00 00 00
```

| Bytes | Node | Meaning |
| --- | --- | --- |
| `00` `01` | `Preamble` | Little endian. |
| `12` `01 00 00 00` | `Object` | Id `1` is `{}`. |
| `26` `01 00 00 00` `00 00 00 00` | `Pending` | Id `1` received no assignments. |
| `09` `01 00 00 00` `03` | `ObjectFlag` | Freeze id `1`. |
| `01` `01 00 00 00` | `Root` | The root is id `1`. |

### A promise

A promise that resolves with `1` after serialization starts. The payload arrives in two chunks: the first ends with the `Root`, the second settles the promise.

```text
00 01   1F 01 00 00 00   01 01 00 00 00
```

```text
03 02 00 00 00 00 00 00 00 00 00 F0 3F   20 01 00 00 00 02 00 00 00
```

| Chunk | Bytes | Node | Meaning |
| --- | --- | --- | --- |
| 1 | `00` `01` | `Preamble` | Little endian. |
| 1 | `1F` `01 00 00 00` | `Promise` | Id `1` is a pending promise. |
| 1 | `01` `01 00 00 00` | `Root` | The root is id `1`. |
| 2 | `03` `02 00 00 00` `00 00 00 00 00 00 F0 3F` | `Number` | Id `2` is `1`. |
| 2 | `20` `01 00 00 00` `02 00 00 00` | `PromiseSuccess` | Resolves id `1` with id `2`. |
