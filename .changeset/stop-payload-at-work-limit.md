---
'seroval': patch
---

Binary `deserialize` now stops the payload when the work limit (SRV029) is passed while a promise settles. It used to reject only that promise and keep decoding, which left later values uncounted.
