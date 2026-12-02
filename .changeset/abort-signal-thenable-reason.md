---
"seroval-plugins": patch
---

An AbortSignal that aborts with a Promise while it is being serialized keeps that Promise as its reason. A rejected Promise no longer fails the serialization.
