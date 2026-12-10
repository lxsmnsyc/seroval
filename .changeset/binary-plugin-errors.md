---
'seroval': patch
---

Binary `deserialize` now reports a plugin that throws on a forged payload as a `SerovalDeserializationError`, as `fromJSON` does, instead of the raw `TypeError`, `RangeError` or `DOMException`.
