---
'seroval': patch
---

`fromJSON`, `fromCrossJSON` and binary `deserialize` now reject an object that holds anything other than the serializer's own iterator node under `Symbol.iterator` or `Symbol.asyncIterator`. They throw `SerovalMalformedNodeError` (SRV008) in the JSON modes and `SerovalMalformedBinaryTypeError` (SRV022) in binary mode.
