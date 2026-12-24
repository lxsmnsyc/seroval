---
'seroval': patch
---

Keep the keys of an array that are not indices, such as the `index`, `input` and `groups` of a `RegExp.prototype.exec` result. Every mode sends them, and the decoders reject an index or `length` given as one of them.
