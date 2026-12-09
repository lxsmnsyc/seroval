---
'seroval': patch
---

The code that `serialize`, `serializeAsync`, `crossSerialize`, `crossSerializeAsync` and `crossSerializeStream` output now marks each rejected promise as handled, as `fromJSON` and binary `deserialize` do. A rejected promise in a field nobody reads no longer causes an unhandled rejection.
