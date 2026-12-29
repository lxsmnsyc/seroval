---
'seroval': patch
---

Binary `deserialize` and `createDeserializer` now count a stream event only once its value exists. An event that named a missing value was counted before it failed, so the same value sent again was not counted.
