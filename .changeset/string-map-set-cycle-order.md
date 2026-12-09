---
'seroval': patch
---

Keep the entry order of a Map or Set that holds a cycle (itself or an ancestor) in `serialize`, `serializeAsync`, `crossSerialize` and `crossSerializeAsync`. An entry that refers to its container no longer moves ahead of the entries before it, and the entries after it keep their place.
