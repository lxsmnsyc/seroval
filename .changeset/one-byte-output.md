---
'seroval': patch
---

Make large `crossSerializeStream`, `crossSerialize` and `serialize` output cheaper to encode in Node.js when it contains promises, streams or iterators. The text itself is unchanged.
