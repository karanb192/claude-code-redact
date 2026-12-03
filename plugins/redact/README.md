# redact

Redacts secrets and PII from every row Claude Code stores, before the model reads it and before the transcript keeps it, and puts the real value back only inside `Edit`, `Write` and `NotebookEdit` arguments so file edits still work.

Built on Claude Code 2.1.288. Proven on 2.1.288 (stages: validate, load, typecheck, test, command, isolation, plus a live interactive session with a real file write). Requires Claude Code 2.1.287 or later.

## What it can reach

    ❯ ./register.ts hooks: session.start, prompt.submit, session.append, tool.call{tool=Edit|Write|NotebookEdit}, prompt.section{name=env_info_simple}, command.run{command=redact}
    ❯ ./register.ts calls: $.command.register, $.fs.exists (via gitleaksHits), $.fs.read (via readTarget), $.fs.stat (via readTarget), $.process.run (via gitleaksHits, startGitleaks), $.state.get, $.state.set, $.ui.log, $.ui.status (via startGitleaks)
    ❯ ./register.ts state writes: redact.counts, redact.restored, redact.salt, redact.vault
    ❯ ./register.ts state reads: redact.counts, redact.restored, redact.salt, redact.vault

By default it runs no process and reads no file. With `restore: same-file` it reads the target of an `Edit`, `Write` or `NotebookEdit` call that carries a known placeholder, to check the value is already there; with `gitleaks` on, it runs the local gitleaks binary.

```
Threat model for redact (draws and remembers; runs gitleaks only when its option is on)
1. Reads:    the text of every prompt and every stored row (prompts, tool results, Claude's blocks, attachments, notices) and the arguments of Edit, Write and NotebookEdit calls, in memory; state keys redact.vault, redact.salt, redact.counts, redact.restored; with restore: same-file, the target file of an Edit, Write or NotebookEdit call that carries a known placeholder; no other files, no env vars, no settings
2. Runs:     nothing by default; with gitleaks on, `gitleaks version` once per load and `gitleaks stdin` once per prompt and per stored row with text, with the row's text on stdin, an explicit --config, cwd and --gitleaks-ignore-path in the plugin's own gitleaks folder, and --ignore-gitleaks-allow
3. Sends:    nothing leaves the machine; no network call, no model call
4. Persists: placeholder-to-value pairs, the salt and counters in $.state for this session only (reset by /clear, /resume, /branch; gone at exit); nothing in $.store, no files
5. Hostile input: a crafted row can only change what gets redacted; the built-in rules are fixed in source, and with gitleaks on the row reaches gitleaks only on stdin, never as an argument, and cannot exempt itself (gitleaks:allow is ignored, the rules file is always passed explicitly, and a .gitleaksignore in the plugin's gitleaks folder fails every scan). A row crafted to look like an archive, which gitleaks skips, loses the canaries and is withheld. A crafted placeholder in a tool argument restores only a value this session hid itself, and under restore: same-file only into a regular file of at most 4 MiB that already holds that value, so an injected prompt cannot have a hidden value written somewhere new (the default, anywhere, restores into any file Edit, Write or NotebookEdit names); an unknown placeholder passes through unchanged. A row that makes a scanner throw is withheld from the model, never stored raw
```

## How it works

1. `prompt.submit`: the typed prompt is scanned and each hit becomes `[REDACTED:LABEL#hash]` before the engine queues it.
2. `session.append`: every row the conversation stores is scanned the same way: tool results (file reads, shell output, MCP results), Claude's own blocks, attachments such as nested memory, notices. The rewritten row is what the model reads and what the session file keeps.
3. `tool.call` on `Edit`, `Write` and `NotebookEdit`: placeholders in the arguments are swapped back for the real value, so an edit to a line that held a key still matches the file. With `restore: same-file` only into a file that already holds the value; the call is refused otherwise. `Bash` never gets the real value.
4. `prompt.section`: one paragraph is appended to the environment section telling Claude the placeholders are opaque.
5. `/redact`: the session total by label and how many placeholders were restored.

The hash is FNV-1a over a per-session salt plus the value, so the same secret gets the same placeholder across rows, edits and compaction summaries, and a placeholder from another session means nothing here.

Detection is deterministic: 25 secret rules and 9 PII rules, regex plus checksums (Luhn, Verhoeff, IBAN and Belgian national number mod-97, the Dutch BSN eleven test, JWT header decode), no model call. The list with sources is in `RULES.md`.

## False positives on ordinary code

A redactor that fires on normal work gets uninstalled in a week, so the number to defend is the false-positive count, not the catch count. `tools/fp-corpus.mjs` shallow-fetches 11 public repositories at pinned commits (lockfiles, Go sums, Terraform, Markdown, minified JS, JWT and PEM test vectors, a dotenv test suite) and scans every text file with the secret rules:

| Files scanned | Secret-rule hits | Real test keys and vectors | Fake fixtures | False positives |
|---|---|---|---|---|
| 42,836 | 68 | 60 | 8 | 0 |

Rerun on Claude Code 2.1.332 with the 34 built-in rules of this version (`url-credentials`, `be-rrn` and `nl-bsn` added): the same counts, so the new rules add no hit on this corpus. The optional gitleaks rules are measured separately, by `tools/check-gitleaks-rules.mjs`.

Every hit was opened at its line and labelled by hand; the labels live in `tools/fp-corpus-labels.json`, so a rerun that produces a new hit shows it as unreviewed instead of counting it. Rerun it yourself:

```
node tools/fp-corpus.mjs
```

The full per-hit list is in `tools/fp-corpus-results.md` at the repo root. The 60 real-shaped hits are complete private keys and signed JWTs published as test vectors, and demo database URLs with a password; a redactor should hide those. The PII rules, off by default, hit 650 times on the same corpus (mostly email addresses in docs), which is why they are opt-in.

## Install

One session: `claude --plugin-dir ./plugins/redact`. To keep it:

```
claude plugin marketplace add karanb192/claude-code-redact
claude plugin install redact@claude-code-redact
```

then `/reload-plugins` in an open session. Installed copies are cached by version: bump `version` before reinstalling.

## Options

Stored under `pluginConfigs` in settings; a change reloads the mod.

- `pii` (boolean, default `false`): also hide email, phone, payment cards, US SSN, Aadhaar, PAN, IBAN, Belgian national numbers and Dutch BSNs. Secrets are always hidden.
- `quiet` (boolean, default `false`): no `redact: hid ...` line in the transcript. `/redact` still reports totals.
- `off` (string, default empty): comma-separated rule ids to skip, for example `generic-secret,email`. Ids are in `RULES.md`.
- `restore` (`anywhere` or `same-file`, default `anywhere`): where a placeholder in `Edit`, `Write` or `NotebookEdit` arguments may turn back into its value. `anywhere` restores into any file, as before. `same-file`, recommended, restores only into a file that already holds the value, so an edit in place works and a hidden value cannot be copied into a new file; the call is refused otherwise.
- `gitleaks` (boolean, default `false`): also scan every prompt and stored row with the local [gitleaks](https://github.com/gitleaks/gitleaks) binary. See [gitleaks (optional)](#gitleaks-optional).
- `gitleaksRules` (file, default empty): absolute path of a gitleaks config to use instead of the bundled `gitleaks/redact.toml`; it must keep the gitleaks default rules.
- `gitleaksPath` (file, default empty): absolute path of the gitleaks executable; empty runs `gitleaks` from `PATH`.

## gitleaks (optional)

Turn on `gitleaks` to run the local gitleaks binary (8.x) as a second detector next to the built-in rules. It is off by default, so the mod behaves as before and starts no process until you opt in.

To turn it on, install the gitleaks 8 binary (`brew install gitleaks`, `sudo pacman -S gitleaks`, or a release from [github.com/gitleaks/gitleaks](https://github.com/gitleaks/gitleaks/releases)), then set `gitleaks` to `true` in `/config`, or under `pluginConfigs` in `~/.claude/settings.json` (the key is `redact` for a session started with `--plugin-dir`). The recommended `restore: same-file` can go alongside it:

```json
"pluginConfigs": {
  "redact@claude-code-redact": {
    "options": { "gitleaks": true, "restore": "same-file" }
  }
}
```

`/redact` then ends with "Gitleaks scans alongside the built-in rules." If it says gitleaks is unavailable, the binary was not found: check `gitleaks version` or set `gitleaksPath`.

- **What it adds.** The gitleaks default rule set (a few hundred token shapes, with entropy and keyword filters) plus the rules in the bundled `gitleaks/redact.toml`: a password in the URL userinfo of any scheme, a token as the whole userinfo (`slack://<token>@channel`), crypt-style password hashes (bcrypt, sha-crypt, argon2, apr1), a secret-named key at the start of a config line with a value of any strength (weak passwords such as `Sunrise01` included; obvious placeholders such as `changeme` and `${VAR}` are skipped), secret-named `-D` JVM properties, `Authorization` headers without a scheme, session cookies, `echo <base64> | base64 -d`, Uptime Kuma push tokens, secret-named XML elements, and a `db-*` family for database clients: password flags of MySQL, MariaDB, SQL Server, Redis, MongoDB, Cassandra, Neo4j, ClickHouse, InfluxDB, H2, Flyway and Liquibase, Oracle `user/password@db`, DB2 `using`, client password variables (`PGPASSWORD`, `MYSQL_PWD`, ...), JDBC, ADO.NET and libpq connection strings, and SQLCipher keys. Ids are listed in `RULES.md`.
- **How it runs.** One `gitleaks stdin` per prompt and per stored row with text, all texts of the row joined on stdin between two fresh canary tokens, the report read as JSON from stdout. A finding is located by its value on the lines gitleaks reported; when the value is not there (gitleaks found it in decoded base64, or it is shorter than 4 characters), those lines are hidden whole. What the free-form rules report is filtered: a value found by its key name must sit under a key whose secret word ends a word of the name (`app_pass`, not `passenger_backend` or `tokenizer`) and must not read as code (`password: string`, `token = this.token`); a value found by its context (after `-p`, in a cookie) is dropped only when it is a reference or a placeholder (`$PASS`, `$(cat f)`, `<password>`). The built-in label wins where both detectors hit the same span; a gitleaks-only hit is labelled by its rule id, for example `[REDACTED:KV_SECRET#...]`.
- **Failure.** A binary that does not answer `gitleaks version` (not installed, wrong path, an error or a 10 s timeout) leaves the built-in rules scanning alone until the next `/reload-plugins`, with a status line and one transcript line saying so. A binary that starts and then fails on a row (exit code, timeout after 10 s, unreadable report, missing canary) makes that row fail closed, like a scanner error. A prompt whose scan fails is scanned again as a row, where it fails closed.
- **Canaries.** gitleaks skips its whole input, with exit code 0 and an empty report, when the input starts like an archive or a binary file (`%PDF-`, `BZh`, ZIP, or `ustar` at byte 257), and a file Claude reads could be crafted that way. Each run therefore writes a fresh fake GitHub token before and after the texts; a report that lacks either one means nothing was scanned, and the row fails closed. A custom `gitleaksRules` must keep the gitleaks default rules (`[extend] useDefault = true`), which find the canaries; without them every row is withheld.
- **Hardening.** The rules file is always passed with `--config`, so a `.gitleaks.toml` in your project cannot replace it. gitleaks reads `.gitleaksignore` from its working folder and from `--gitleaks-ignore-path`; both are the plugin's own `gitleaks/` folder, never the scanned project, and a `.gitleaksignore` found there fails the scan. `--ignore-gitleaks-allow` keeps scanned text from exempting itself with a `gitleaks:allow` comment.
- **Cost.** About 20 ms per prompt or row on a laptop, about 0.7 s for a 1 MB tool result.
- **Checking the rules.** `node tools/check-gitleaks-rules.mjs` runs the real gitleaks over 147 synthetic cases in `tests/fixtures/gitleaks-cases.json` (82 to hide, 65 near misses that must stay untouched), through the mod's own code path; CI runs it with a pinned gitleaks. The test kit cannot: it starts no process.
- **Rules off.** `off` takes `gitleaks:<id>` to skip one gitleaks rule, or `gitleaks` to skip all of them.

## Limitations

- **Three host bookkeeping records are stored as made and can hold a raw value.** The engine lets a mod rewrite the conversation rows the model reads, not the records around them. (a) The `toolUseResult` record of a `Write`, `Edit` or `NotebookEdit` call keeps the file content as written, so a value restored into a file lands there in clear. (b) A slash command's `args` stamp keeps the typed arguments. (c) In headless `claude -p` only, the `queue-operation` record keeps the typed prompt, because it is written before `prompt.submit` runs; an interactive session writes no such record. None of the three is sent to the model.
- **`tool_use` blocks are not rewritable.** The engine puts the model's own tool call blocks back as made; a mod may rewrite text blocks and tool results only. The model only ever sees placeholders, so a raw value in a tool call means it came from text the rules missed.
- **A secret the rules do not know stays visible.** Generic `key=value` detection needs the value to look like a secret (length and entropy): `password=hunter2` is caught, `token=abc` is not.
- **`restore: same-file` checks for the value, not its origin.** A short value that happens to occur in the target file (in a README, say) may be restored there. A target over 4 MiB, or one that is not a regular file, is always refused.
- **gitleaks findings outside the text hide whole lines.** A secret gitleaks finds only after decoding (base64 inside a line) cannot be located by value, so the lines it reported are hidden whole; a long minified line goes with it.
- **A secret split across two rows, or shown partially** (the last four characters), is not caught.
- **Images are not scanned.** A screenshot of a key goes through.
- **Claude cannot search for a secret by value.** `Grep` for a placeholder finds nothing. Search by the line around it.
- **Plugins loaded ahead of this one** see the row before it is rewritten.
- **The screen may show a row just before its rewrite.** The model and the session file never see that form.
- **Nothing is drawn in `claude -p`, the SDK, the VS Code panel or cloud sessions.** The `redact: hid ...` line arrives as `ui_log` there. `/redact` works everywhere.
- **A pattern guard is not a permission rule.** A determined prompt can describe a secret in words the rules do not match.

## Uninstall

Disable it in `/plugin`. It leaves nothing: no store keys, no files.
