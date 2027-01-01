---
'seroval': patch
---

Binary `deserialize` and `createDeserializer` now count what a plugin gets again through a value that another plugin built. Such a value counted only when it was a string, a buffer or an error message. Any other value now counts as the data that plugin was given, so a plugin that hands on its data in a field or a list no longer makes repeats of it free. A long chain of plugin values that each hold the next can now reach the limit and throw `SerovalBinaryWorkLimitError` (SRV029). Raise `maxRepeatedPluginBytes` for a trusted sender of such data.
