---
'seroval': patch
---

Reject a reference node whose id no earlier node declared in `fromJSON` and `fromCrossJSON`. They returned `undefined` for it before, which hid a payload that was edited or built in the wrong order. A `fromCrossJSON` call per chunk without a shared `refs` map now throws on a cross-chunk reference instead of returning `undefined`.
