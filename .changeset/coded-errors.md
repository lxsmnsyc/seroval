---
'seroval': minor
---

- Every error that seroval throws because of the data extends `SerovalError` and has a `code` from `SRV001` to `SRV028`. Each code has a page at `https://seroval.vercel.app/docs/errors/<code>`.
- `name` is the class name, such as `'SerovalMalformedNodeError'`, instead of `'Error'`.
- `step` is `'parse'`, `'serialize'` or `'deserialize'`. The three step wrappers take the code of the error they wrap.
- Errors carry the fields their code needs, such as `path`, `nodeType`, `nodeId`, `tag` and `limit`.
- Production messages hold the code, the step and the link, such as `Seroval SRV008 (deserialize): https://seroval.vercel.app/docs/errors/SRV008`.
- Development messages are rewritten, and parse errors end with the path to the failing value. Code that matches message text must check `code` instead.
- A buffer larger than `maxBase64Length` has a `SerovalBase64LimitError` (`SRV020`) as its `cause` instead of a `RangeError`.
- An invalid `maxBase64Length` option is still a `RangeError`, now with the code `SRV019`.
- Add `SerovalStreamConsumedError` and `SerovalStreamOutputError`.
- Add `ERROR_CODES`, `getCatalogEntry`, `getDevMessage`, `getProdMessage` and `DOCS_ERRORS_URL` to read the catalog.
