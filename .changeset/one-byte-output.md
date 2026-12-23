---
'seroval': patch
---

Make large `serialize` and `crossSerialize` output cheaper to encode in Node.js when it contains promises, streams or iterators. The text itself is unchanged.
