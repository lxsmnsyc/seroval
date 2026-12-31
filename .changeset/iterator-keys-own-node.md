---
'seroval': patch
---

`fromJSON` and `fromCrossJSON` now reject an object that holds anything other than the serializer's own iterator node under `Symbol.iterator` or `Symbol.asyncIterator`, with a `SerovalMalformedNodeError`.
