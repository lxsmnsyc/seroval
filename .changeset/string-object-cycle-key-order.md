---
'seroval': patch
---

Keep the key order of an object that holds a cycle (itself or an ancestor) in `serialize`, `serializeAsync`, `crossSerialize` and `crossSerializeAsync`. A key whose value refers back to the object no longer moves behind the keys that follow it.
