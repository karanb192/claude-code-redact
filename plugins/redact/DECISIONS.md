# Decisions: redact

## Decisions
- Redact at `session.append`, the one event that sees every row before it is stored and sent (prompts, tool results, Claude's own blocks, attachments, notices). Rejected: rewriting results in `tool.call` after `next(e)`, because it misses prompts, attachments and plugin notes, and it leaves the transcript file raw.
- Also redact at `prompt.submit`. Rejected: relying on `session.append` alone, because the engine writes a `queue-operation` record and a command's `args` stamp from the typed text, and those are stored as made. `prompt.submit` cleans the text the screen echoes and the command args; the headless `-p` path still writes the queue record first (see Assumptions).
- Restore real values only inside `Edit`, `Write` and `NotebookEdit` arguments. Rejected: restoring in `Bash`, because the model could echo a placeholder into a network command and the real value would leave the machine.
- Placeholders are `[REDACTED:LABEL#hash]` with an FNV-1a hash of a per-session salt plus the value. Rejected: HMAC with `node:crypto`, because the validator admits no bare import other than `claude-code`. Rejected: a counter, because the same value must map to the same placeholder across rows so edits and compaction summaries line up.
- Fail closed. A row the scanner throws on is stored as `[redact withheld this content ...]` with its `tool_use_id` kept. Rejected: fail open, because a redactor that stores raw on error is a redactor that stops working silently.
- PII rules are opt-in (`pii: true`). Rejected: on by default, because email addresses and phone numbers in code and docs are common and mostly harmless, and a redactor that hides a package author's email on every read gets switched off.
- One standing note in the `env_info_simple` section tells Claude the placeholders are opaque. Rejected: no note, because Claude otherwise asks the person for the hidden value or tries to "fix" the placeholder. Rejected: `prompt.compose`, because adding a section is more surface than appending to one that is always rendered.
- The vault lives in `$.state`, not `$.store`. Rejected: `$.store`, because real values would persist across sessions on disk.
- No `turn.complete` line and no `$.ui.notice`. Rejected: a per-turn summary, because the per-row `$.ui.log` line already says what was hidden and where; `$.ui.notice` is removed when the tool call resolves, which is before the result row is appended.
- The scrub logic is a pure module (`hooks/scrub.ts`) tested directly. Rejected: testing it through `session.append` in the kit, because on Claude Code 2.1.288 a test stub for `session.append` cannot answer (every answer must follow a `next`, and nothing is beneath the stub).

### Built-in rules and restore
- Partly overlapping hits merge into one. Rejected: skipping the later hit, as before, because its tail past the earlier hit stayed visible.
- `url-credentials` covers mail, file transfer and directory URLs that carry a password, with the plausibility check of `db-connection-url`. Rejected: extending `db-connection-url`, whose label `DB_URL` would then name an SMTP URL; any scheme, because `https://user:pass@` is common in docs (the gitleaks rule `credential-url` covers it for those who opt in).
- `be-rrn` needs no context: its date fields and mod-97 check digits pass about one random eleven-digit number in several thousand, and exports carry it without a label. `nl-bsn` needs its name in front: one random nine-digit number in eleven passes the eleven test.
- `restore: same-file` (recommended) restores a value only into a regular file of at most 4 MiB that already holds it, so an injected instruction cannot copy it into a tracked or public file. `$.fs.stat` comes first, so a pipe is never read; a notebook also matches the JSON-escaped value; the standing note names the rule only when it is on. Rejected: `same-file` by default, because it refuses edits that worked before; the default stays `anywhere`, so an upgrade changes nothing.

## Verified since
- The `$.ui.log` line draws in the terminal transcript as `redact: hid 1 AWS_KEY in your prompt`; the engine prefixes the plugin name, so the mod's own text carries none.
- Live interactive session on 2.1.288: the prompt echo showed the placeholder, Claude's `Write` call carried it, the file on disk holds the real value, `/redact` reported one restoration. The session file held the placeholder in every conversation row; the only raw copy was the `toolUseResult` record of the `Write` (the file content as written), which the engine stores as made.
- An interactive session writes no `queue-operation` record at all; only the headless `-p` path does, and there it is written before `prompt.submit` runs.

## Assumptions not verified
- Subagent rows and subagent `Edit` calls pass through the same hooks with `agentId` set, as the types say. If wrong: a subagent could read a raw secret. How to check: run a subagent that reads a file with a fake key and grep its rows in the session file.
- `$.state` survives `/reload-plugins`, so placeholders made before a reload still restore. If wrong: an edit using an older placeholder fails and Claude re-reads the file. How to check: hide a value, run `/reload-plugins`, ask for an edit of that line.
