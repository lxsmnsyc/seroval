---
'seroval': patch
---

Fix invalid JavaScript output when a compiler drops function source, such as Bun with `--no-compile-function-source`. seroval now uses a copy of each helper's source from its own build when `toString()` returns `[native code]`.
