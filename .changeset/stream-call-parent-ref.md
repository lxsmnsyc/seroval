---
'seroval': patch
---

Fix `serialize` and `crossSerialize` output for a stream that sends the object holding it. The stream got `undefined` instead of that object.
