---
'seroval-plugins': patch
---

Fix invalid JavaScript output from `AbortSignalPlugin`, `FormDataPlugin` and `ReadableStreamPlugin` when a compiler drops function source, such as Bun with `--no-compile-function-source`. The plugins now use a copy of each factory's source from their own build when `toString()` returns `[native code]`.
