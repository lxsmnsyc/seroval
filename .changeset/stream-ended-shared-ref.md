---
'seroval': patch
---

Fix `crossSerializeStream` and `toCrossJSONStream` reading a shared value before it is defined when a stream that already ended is serialized next to another reference to that value. The events of such a stream now parse after the value that holds the stream.
