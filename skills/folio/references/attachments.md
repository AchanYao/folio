# Folio Attachments

Use the `folio` CLI (`folio attachment upload|download`) to stream attachment bytes over HTTP instead of tool JSON or base64. Keep tokens out of argv/output/logs and disable HTTP redirects when sending credentials. See [capabilities.md](capabilities.md) for tool transport and [../SKILL.md](../SKILL.md) for routing and stage execution.

## CLI commands

- **Upload:** `folio attachment upload <taskId> <filePath> [--filename <name>] [--mime <type>]`
  - Streams a non-empty regular local file as `multipart/form-data` (part `file`) to `POST <baseUrl>/api/agent/v1/tasks/{taskId}/attachments` without following redirects. The CLI rejects empty or non-regular files locally; the server limit is **25 MiB** (`413 too_large`, `400 bad_file`).
  - Prints the HTTP `201` server JSON (`attachment.id`, `attachment.filename`, `attachment.sizeBytes`, `attachment.sha256`) to stdout. Report local validation or server errors as returned.
- **Download:** `folio attachment download <taskId> <attachmentId> [-o|--output <path>] [--force]`
  - Streams `GET <baseUrl>/api/agent/v1/tasks/{taskId}/attachments/{attachmentId}` (HTTP `200`, no redirects), validates `Content-Length`/`Content-Range`, and discards partial temp files on error.
  - `-o <path>` / `--output <path>`: write to `<path>` (parent directory must already exist). Atomically replaces an existing file even without `--force`; choose an unused path unless overwrite is authorized.
  - `-o -`: writes raw bytes to stdout without redaction. Save to a file instead when stdout is logged or captured.
  - Omitting `-o`: saves to the current directory using the sanitized `Content-Disposition` filename; refuses to overwrite an existing file unless `--force` is passed.
  - Prints `{ attachmentId, path, sizeBytes }` JSON to stdout when writing to a file. If an expected SHA-256 is available, save to a file and verify it before use; the CLI checks lengths, not digests.

## Linked-task download (direct HTTP only)

`folio attachment download` supports only `/api/agent/v1/tasks/{taskId}/attachments/{attachmentId}`. To download a **directly linked task's** attachment under a stage token (`folio_run_`), send a streaming HTTP `GET` to:

`{baseUrl}/api/agent/v1/tasks/{taskId}/linked/{linkedTaskId}/attachments/{attachmentId}`

The stage's own `taskId` comes first and `linkedTaskId` must be directly linked. Review brief attachments are not visible or downloadable through this linked route. URL-encode each ID path segment, send `Authorization: Bearer <token>`, disable redirects, expect HTTP `200`, write to a safe path without overwriting existing files unless requested, discard partial files on error, and verify `Content-Length` or expected SHA-256 when available. Stage context's `readMore.attachments` points to the same route when visible linked attachments exist.

## Credential resolution and isolation

Shared by `folio tool`, `folio attachment`, and any direct HTTP attachment download. Trim environment values and treat blanks as unset.

1. **Inside a stage** (`FOLIO_TASK_ID` or `FOLIO_STAGE_RUN_ID` is set):
   - If `FOLIO_TOKEN` is set, require `FOLIO_BASE_URL` and use only this pair (ignore personal config and `DESK_*`).
   - If `FOLIO_TOKEN` is absent, read both `baseUrl` and `token` as a pair from personal config and ignore `FOLIO_BASE_URL` / `DESK_*`.
2. **Outside a stage:** resolve `baseUrl` from `FOLIO_BASE_URL` → `DESK_URL` and `token` from `FOLIO_TOKEN` → `DESK_TOKEN`; fill only missing values from personal config (skip reading the file when both are already set).
3. **Personal config:** `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json` (`{"baseUrl":"...","token":"..."}`). Read only inside the `folio` CLI or HTTP client process. If missing, stop and report the missing configuration.

Never read config tokens into context or expose tokens in argv, output, or logs, and keep redirects disabled when sending credentials. Never read site credentials, browser cookies, or `mcp_servers.json`, guess a local site address, or retry with another identity. On `401`/`403`, stop and report the redacted error—never switch tokens or escalate identities. CLI text-output redaction does not sanitize raw bytes written with `-o -`; keep that output out of logs unless explicitly intended.
