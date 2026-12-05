---
'seroval': minor
'seroval-plugins': minor
---

Add binary mode, exported from `seroval/binary`. `binary.serialize` streams a value as `Uint8Array` chunks, and `binary.deserialize` rebuilds it from those chunks without evaluating code. It supports the same types as the other modes, references shared between payloads through `binary.createReferenceMap()` or a `binary.createDeserializer()` session, live streams and isomorphic references. Plugins support it through a `binary` section, and every plugin in `seroval-plugins/web` has one.

The `maxArrayBufferLength` and `maxArrayLength` options of `binary.deserialize` limit the size of the input, 1,000,000 each by default. Typed arrays and `DataView` hold at most 1,000,000 elements in both directions.

Binary mode errors have the codes `SRV021` to `SRV028`. Its size limits throw `SerovalArrayBufferLimitError` (`SRV027`) and `SerovalArrayLengthLimitError` (`SRV028`), and an invalid limit option throws a `RangeError` with the code `SRV026`.
