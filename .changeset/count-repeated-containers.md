---
'seroval': patch
---

Binary `deserialize` and `createDeserializer` now count the strings and buffers that a plugin gets again through an array, object or other container that its data names more than once, and those in a value that a stream sends again. Past the limit they throw `SerovalBinaryWorkLimitError` (SRV029). References that point back at a parent are not counted. The new `maxRepeatedPluginBytes` option raises the limit for a trusted sender of large linked data. A `Plugin` node whose data is not complete yet, because an id in it is not declared or a container in it is still open, is rejected with `SerovalMalformedBinaryTypeError` (SRV022). Once a payload passes a work limit, every later payload that shares its reference map stops with SRV029 too.
