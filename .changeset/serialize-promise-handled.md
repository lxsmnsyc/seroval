---
'seroval': patch
---

The code that `serializeAsync`, `crossSerializeAsync`, `crossSerializeStream` and `compileJSON` output now marks each rejected promise as handled, as `fromJSON` and binary `deserialize` do. A rejected promise in a field nobody reads no longer causes an unhandled rejection.
