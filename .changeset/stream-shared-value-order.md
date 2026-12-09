---
'seroval': patch
---

Fix a value shared by several stream events decoding as `undefined` or failing with `m is not a function` in `serializeAsync`, `crossSerializeAsync`, `toJSONAsync` and `toCrossJSONAsync`. The first place in the output that uses a shared value now defines it.
