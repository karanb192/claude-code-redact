import { placeholderShaped, plausibleSecret, type Hit } from './rules'

// Optional second detector: the local gitleaks binary, run on the text of a row through stdin.
// This module is pure (argv, stdin, report checks, locating findings); register.ts owns the process call.

/** One gitleaks finding, reduced to what redaction needs; `match` is the whole match, key name included. */
export type Finding = { rule: string; secret: string; match: string; startLine: number; endLine: number }

/** How to start gitleaks. */
export type GitleaksCommand = {
  /** The gitleaks executable, a name on PATH or an absolute path. */
  binary: string
  /** The rules file passed with --config. */
  config: string
  /** A folder this plugin ships (its `gitleaks/` folder): the child's cwd and its --gitleaks-ignore-path. */
  workdir: string
}

/**
 * Two fresh fake tokens, one written before the texts and one after. gitleaks skips its whole input,
 * with exit code 0 and an empty report, when that input looks like an archive or a binary file (magic
 * bytes such as `%PDF-` or `ustar`), and a row could be crafted to look like one. A report that lacks
 * either canary means the input was not scanned, so the row fails closed.
 */
export type Canaries = { head: string; tail: string }

/** A value shorter than this is never searched for: it would hit ordinary words. */
export const MIN_SECRET_LENGTH = 4

/**
 * Rules that find a value by the name of its key, where code with the same names is common
 * (`password: string`, `token = this.token`). Their values pass every plausibility check, and their
 * key name must hold a secret word that ends a word of the name: `db_password`, `JOB_SECRET_VALUE`,
 * `xtoken`, but not `passenger_backend`, `tokenizer`, `secrets` or `TRUSTED_KEYS`.
 */
export const KEY_NAMED_RULES: ReadonlySet<string> = new Set(['kv-secret', 'generic-api-key'])

/**
 * Rules whose context already says the match is a value: after `-p`, in a cookie, in a URL. Their
 * values are dropped only when they are a reference or a placeholder (`$PASS`, `$(cat f)`, `${X}`,
 * `<password>`), never for looking like code: a password such as `ab1.c2` reads as a member chain.
 */
export const CONTEXT_RULES: ReadonlySet<string> = new Set([
  // gitleaks default rules
  'curl-auth-user', 'curl-auth-header',
  // gitleaks/redact.toml
  'jvm-property-secret', 'credential-url', 'token-url-userinfo', 'authorization-raw', 'session-cookie',
  'base64-decode-inline', 'uptime-kuma-push', 'xml-secret-element', 'db-cli-password', 'db-cli-userpass',
  'db-cli-using', 'db-env-password', 'db-conn-string-password', 'db-jdbc-oracle-userpass', 'sqlcipher-key',
])

// a secret word followed by the end of the name, a separator or a digit, never by another letter
const SECRET_WORD = /(?:pass(?:word|wd|phrase)?|pwd|secret|token|salt|dsn|credentials?|(?:api|app|access|master|encryption|signing|private|secret|client)[_.-]?key|key|auth)(?![a-z])/

// type annotations and literals a key-name rule reads as a value: `password: string`, `token = None`
const NOT_VALUES = new Set([
  'string', 'number', 'boolean', 'bool', 'int', 'integer', 'float', 'double', 'str', 'bytes', 'any',
  'unknown', 'object', 'readonly', 'optional', 'none', 'nil', 'null', 'undefined', 'true', 'false',
  'yes', 'no', 'on', 'off', 'enabled', 'disabled', 'bearer', 'basic', 'digest', 'negotiate',
])

const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

// The shape of a GitHub personal access token, which the gitleaks default rule `github-pat` finds.
function canary(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(36))
  return 'ghp_' + Array.from(bytes, (b) => ALPHANUMERIC[b % ALPHANUMERIC.length]).join('')
}

export function newCanaries(): Canaries {
  return { head: canary(), tail: canary() }
}

export function gitleaksArgv(command: GitleaksCommand): string[] {
  return [
    command.binary, 'stdin',
    // always explicit: a .gitleaks.toml in the scanned project must not replace the rules
    '--config', command.config,
    // gitleaks reads .gitleaksignore from this path and from its cwd; both are the plugin's own folder
    '--gitleaks-ignore-path', command.workdir,
    // the scanned text must not be able to exempt itself with a gitleaks:allow comment
    '--ignore-gitleaks-allow',
    '--report-format', 'json', '--report-path', '-',
    // findings are data, not failure, so any other exit code is an error
    '--exit-code', '0',
    '--no-banner', '--no-color', '--log-level', 'error',
  ]
}

/** The line number of the first text in the stdin built by `gitleaksStdin`: the head canary is line 1. */
export const FIRST_TEXT_LINE = 2

/** The texts of a row joined with newlines, between the two canary lines. */
export function gitleaksStdin(texts: readonly string[], canaries: Canaries): string {
  return `redact canary ${canaries.head}\n${texts.join('\n')}\nredact canary ${canaries.tail}\n`
}

/** Parses a JSON report. Throws on anything unexpected, so the caller fails closed. */
export function parseReport(stdout: string): Finding[] {
  const report: unknown = JSON.parse(stdout)
  if (!Array.isArray(report)) throw new Error('gitleaks report is not a JSON array')
  return report.map((item: unknown, i) => {
    const f = item as Record<string, unknown> | null
    if (
      f === null || typeof f !== 'object' ||
      typeof f.RuleID !== 'string' || typeof f.Secret !== 'string' || typeof f.Match !== 'string' ||
      typeof f.StartLine !== 'number' || typeof f.EndLine !== 'number'
    ) throw new Error(`gitleaks report entry ${i} has an unexpected shape`)
    return { rule: f.RuleID, secret: f.Secret, match: f.Match, startLine: f.StartLine, endLine: f.EndLine }
  })
}

/**
 * Checks that gitleaks reported both canaries and returns the other findings. Throws when a canary is
 * missing: gitleaks skipped the input, or the rules file does not include the default rules.
 */
export function withoutCanaries(findings: readonly Finding[], canaries: Canaries): Finding[] {
  const values = new Set(findings.map((f) => f.secret))
  if (!values.has(canaries.head) || !values.has(canaries.tail)) {
    throw new Error('gitleaks did not report its canaries, so the text was not scanned')
  }
  return findings.filter((f) => f.secret !== canaries.head && f.secret !== canaries.tail)
}

/** A placeholder label from a gitleaks rule id: `github-pat` becomes `GITHUB_PAT`. */
export function labelFor(rule: string): string {
  const label = rule.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64)
  return label || 'GITLEAKS'
}

/** The plausibility check for values of CONTEXT_RULES: no reference, placeholder or type name. */
export function plausibleContextValue(v: string): boolean {
  // number[], string?, readonly: a type annotation, possibly an array or optional one
  if (NOT_VALUES.has(v.toLowerCase().replace(/(?:\[\])+$|\?$/, ''))) return false
  // a call or a command substitution: getToken(), $(cat /etc/secret)
  return plausibleSecret(v) && !placeholderShaped(v) && !v.includes('(')
}

/** The plausibility check for values of KEY_NAMED_RULES: also no member chain of plain names. */
export function plausibleGenericValue(v: string): boolean {
  // this.password, req.body.pwd
  return plausibleContextValue(v) && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(v)
}

/**
 * The key name in front of a key-named match, lowercased: what precedes the first `:` or `=`, without
 * wrapper tags (`<bash-stdout>`), a `cat -n` line number, `export`, a YAML list dash or quotes.
 */
export function keyNameOf(match: string): string {
  const key = (match.split(/[:=]/, 1)[0] ?? '').replace(/^(?:<[a-z][a-z0-9-]*>)+/i, '')
  return key.replace(/^\s*\d+\t/, '').replace(/^\s*(?:export\s+|-\s+)?/, '').replace(/["'`\s]/g, '').toLowerCase()
}

/** True when the key name holds a secret word that ends a word of the name. */
export function secretNamedKey(key: string): boolean {
  return SECRET_WORD.test(key)
}

/** True when `off` skips every gitleaks rule, so gitleaks need not run at all. */
export function allGitleaksOff(off: ReadonlySet<string>): boolean {
  return off.has('gitleaks')
}

function keep(f: Finding, off: ReadonlySet<string>): boolean {
  if (allGitleaksOff(off) || off.has(`gitleaks:${f.rule}`)) return false
  if (KEY_NAMED_RULES.has(f.rule)) return secretNamedKey(keyNameOf(f.match)) && plausibleGenericValue(f.secret)
  return !CONTEXT_RULES.has(f.rule) || plausibleContextValue(f.secret)
}

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return starts
}

/**
 * Turns the findings of one gitleaks run over `gitleaksStdin(texts)` into hits per text.
 *
 * A finding is located by its value within the lines gitleaks reported, because gitleaks counts
 * columns in bytes. When the value is not there (gitleaks found it in decoded base64, or it is too
 * short to search for), the reported lines are hidden whole, so nothing it reported stays visible.
 */
export function locate(texts: readonly string[], findings: readonly Finding[], off: ReadonlySet<string> = new Set()): Hit[][] {
  const hits: Hit[][] = texts.map(() => [])
  const starts = texts.map(lineStarts)
  const firstLine: number[] = []
  let line = FIRST_TEXT_LINE
  for (const s of starts) {
    firstLine.push(line)
    line += s.length
  }

  for (const f of findings) {
    if (!keep(f, off)) continue
    const label = labelFor(f.rule)
    texts.forEach((text, t) => {
      const lines = starts[t]!
      const from = Math.max(f.startLine, firstLine[t]!) - firstLine[t]!
      const to = Math.min(f.endLine, firstLine[t]! + lines.length - 1) - firstLine[t]!
      if (from > to) return
      const start = lines[from]!
      const next = lines[to + 1]
      const end = next === undefined ? text.length : next - 1
      let found = false
      if (f.secret.length >= MIN_SECRET_LENGTH) {
        for (let at = text.indexOf(f.secret, start); at !== -1 && at + f.secret.length <= end; at = text.indexOf(f.secret, at + f.secret.length)) {
          hits[t]!.push({ id: `gitleaks:${f.rule}`, label, kind: 'secret', start: at, end: at + f.secret.length, value: f.secret })
          found = true
        }
      }
      if (!found && end > start) {
        hits[t]!.push({ id: `gitleaks:${f.rule}-line`, label, kind: 'secret', start, end, value: text.slice(start, end) })
      }
    })
  }
  return hits
}
