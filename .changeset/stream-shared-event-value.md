---
'seroval': patch
---

Async serialization of a stream keeps a value shared by several events as one object. Before, it could decode as `undefined` or throw.
