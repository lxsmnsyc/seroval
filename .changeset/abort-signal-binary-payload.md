---
'seroval-plugins': patch
---

Binary `deserialize` of `AbortSignalPlugin` now refuses a payload that is not an object or has neither `reason` nor `controller` with `SerovalMalformedNodeError`, instead of a raw `TypeError`.
