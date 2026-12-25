# Desktop diagnostic export (schema 2)

The save dialog writes a redacted support snapshot, not a raw process log.
An export can succeed even when a local service cannot answer every request.
Check `collection.partial` and `collection.sections` before interpreting missing data.
Older schema-2 reports may not have these additive fields; treat their completeness as unknown.

- Each of `state`, `tasks` and `processing` has one collection status:
  `ok`, `timeout`, `unavailable`, `invalid_response`, or `request_failed`.
- `ok` means a usable snapshot was returned. It does **not** mean the reported operation succeeded.
  An empty valid section differs from one that could not be collected.
- A journal I/O failure still has its legacy `diagnostics.storageCode`.
  Optional `storageDetail` identifies the fixed stage (`stat`, `read`, `parse`, `mkdir`,
  `open`, `write`, `sync`, `close`, or `replace`) and a coarse cause.
  The detail describes the journal itself, not the reported task.
- Recorded desktop actions return the same allowlisted failure code they record.
  Unrecognized errors stay `native_operation_failed`; a raw exception, path or account identifier
  must never be added to explain an unknown code.

When asking for support, include the app version, operating system and the visible fixed error code.
Review the export before sharing it. No account credentials or media files are needed.
