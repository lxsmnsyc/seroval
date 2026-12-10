---
'seroval': patch
---

Fix `createStream` and serialized streams when a listener throws, subscribes or sends events during delivery. A listener that throws from `throw` or `return` no longer leaves the stream open: the stream ends first, the other listeners still get the event, and the first error is rethrown afterward. A listener that throws from `next` no longer stops the listeners after it from getting the value. A listener added inside a `next` callback now gets that value once instead of twice, and a listener that ends the stream during its own replay no longer gets a second end. A listener that unsubscribes and subscribes again inside a callback no longer makes the listener list grow.

A `next`, `return` or `throw` sent from inside a listener now returns before the other listeners see the event. They get it after the current event has reached every listener, so every listener sees the events in the order they were sent.
