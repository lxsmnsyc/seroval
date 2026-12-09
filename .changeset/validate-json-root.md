---
'seroval': patch
---

Throw a Seroval error from `fromJSON` and `compileJSON` when the payload root is not an object, or its `f` is not an integer, or its `m` is not an array of non-negative integers. They used to throw a bare `TypeError`.
