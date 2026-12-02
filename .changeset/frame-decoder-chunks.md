---
"@seroval/transport": patch
---

A frame stream releases each chunk's buffer after the chunk has been read. A partial frame used to keep every earlier chunk until a later chunk ended on a frame boundary.
