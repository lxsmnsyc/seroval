---
'seroval': patch
---

Fix `createStream` and serialized streams when a listener throws, subscribes or sends events during delivery. A listener that throws from `throw` or `return` no longer leaves the stream open: the stream ends first, the other listeners still get the event, and the first error is rethrown afterward. A listener that throws from `next` no longer stops the listeners after it from getting the value. A listener added inside a `next` callback now gets that value once instead of twice, and a listener that ends the stream during its own replay no longer gets a second end. An event sent from inside a listener now reaches every listener in the order it was sent. The serialized stream code is smaller.
