---
'seroval': patch
---

An error with the own `name` `'Error'` keeps that name after a round trip, including an `AggregateError`. An `AggregateError` with its default name no longer sends a `name`. An `AggregateError` subclass that does not set its own `name` now decodes with its class name, as an `Error` subclass already did.
