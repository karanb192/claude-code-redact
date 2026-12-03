import type { EngineInterface, PluginOptions, Register, SessionAppendInput } from 'claude-code'
import { atom, read, update } from 'claude-code'
import { allGitleaksOff, gitleaksArgv, gitleaksStdin, locate, newCanaries, parseReport, withoutCanaries, type GitleaksCommand } from './gitleaks'
import type { Hit } from './rules'
import { PLACEHOLDER, describe, fnv1a, redactBlocks, redactText, restore, tally, textsOf, withhold, type ExtraHits, type Settings } from './scrub'

const vault = atom({ plugin: 'redact', key: 'vault' } as const, {} as Record<string, string>)
const salt = atom({ plugin: 'redact', key: 'salt' } as const, '')
const counts = atom({ plugin: 'redact', key: 'counts' } as const, {} as Record<string, number>)
const restored = atom({ plugin: 'redact', key: 'restored' } as const, 0)

function note(scope: Restore): string {
  const where = scope === 'same-file' ? ', and only into a file that already holds that value' : ''
  return [
    'Redaction notice: strings shaped like [REDACTED:LABEL#hex] are placeholders a local redactor inserted',
    'in place of secrets and personal data before you saw them. The real value is restored only when a',
    `placeholder is passed verbatim in Edit, Write or NotebookEdit arguments${where}. Never ask the person for the`,
    'hidden value, never try to reconstruct it, and never rely on a placeholder in a shell command.',
  ].join(' ')
}

const DOORS: Record<string, string> = {
  'prompt': 'your prompt',
  'command': 'a command result',
  'response': "Claude's reply",
  'tool-result': 'a tool result',
  'tool-message': 'a tool message',
  'delivery': 'a delivered message',
  'attachment': 'an attachment',
  'hook-context': 'hook context',
  'note': 'a plugin note',
  'compaction': 'the compaction summary',
  'notice': 'a notice',
}

const GITLEAKS_TIMEOUT_MS = 10_000
const GITLEAKS_PROBE_TIMEOUT_MS = 10_000
// $.fs.read answers at most 4 MiB; a larger file cannot be checked, so a restore into it is refused
const MAX_RESTORE_TARGET_BYTES = 4 * 1024 * 1024

function settings(options: PluginOptions): Settings {
  const off = typeof options.off === 'string' ? options.off.split(',').map(s => s.trim()).filter(Boolean) : []
  return { pii: options.pii === true, quiet: options.quiet === true, off: new Set(off) }
}

type Restore = 'same-file' | 'anywhere'
type GitleaksOptions = { binary: string; config: string }

function optionText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function gitleaksOptions(options: PluginOptions): GitleaksOptions | null {
  if (options.gitleaks !== true) return null
  return { binary: optionText(options.gitleaksPath) || 'gitleaks', config: optionText(options.gitleaksRules) }
}

function restoreScope(options: PluginOptions): Restore {
  return options.restore === 'same-file' ? 'same-file' : 'anywhere'
}

// The text of a regular file of at most MAX_RESTORE_TARGET_BYTES, or '' for anything else: a missing
// file, a directory, or a pipe a read would wait on.
async function readTarget($: EngineInterface, path: string): Promise<string> {
  try {
    const stat = await $.fs.stat(path)
    if (stat.kind !== 'file' || stat.size > MAX_RESTORE_TARGET_BYTES) return ''
    const content = await $.fs.read(path)
    return typeof content === 'string' ? content : ''
  } catch {
    return ''
  }
}

// A notebook is JSON, so a value with a quote, a backslash or a newline is stored escaped.
function holds(content: string, value: string, notebook: boolean): boolean {
  return content.includes(value) || (notebook && content.includes(JSON.stringify(value).slice(1, -1)))
}

async function ensureSalt($: EngineInterface): Promise<string> {
  const have = await read($, salt)
  if (have) return have
  const fresh = fnv1a(String(Math.random()) + String(Date.now())) + fnv1a(String(Math.random()) + String(performance.now()))
  await update($, salt, () => fresh)
  return fresh
}

async function remember($: EngineInterface, pairs: ReadonlyArray<readonly [string, string]>, found: Record<string, number>, cfg: Settings, place: string): Promise<void> {
  await update($, vault, v => ({ ...v, ...Object.fromEntries(pairs) }))
  await update($, counts, c => {
    const total: Record<string, number> = { ...c }
    for (const [label, n] of Object.entries(found)) total[label] = (total[label] ?? 0) + n
    return total
  })
  if (!cfg.quiet) $.ui.log(`hid ${describe(found)} in ${place}`)
}

function where(e: SessionAppendInput): string {
  const agent = e.agentId ? ' (subagent)' : ''
  return (DOORS[e.door] ?? e.door) + agent
}

// Resolved once per module load: register runs again on every reload and resets it.
let resolvedGitleaks: Promise<GitleaksCommand | null> | undefined

// The gitleaks command, or null when the option is off or the binary does not start. A binary that
// does not start degrades to the built-in rules with a visible warning until the next reload; a binary
// that starts and then fails on a row makes that row fail closed (see session.append).
function resolveGitleaks($: EngineInterface, leaks: GitleaksOptions | null): Promise<GitleaksCommand | null> {
  resolvedGitleaks ??= startGitleaks($, leaks)
  return resolvedGitleaks
}

async function startGitleaks($: EngineInterface, leaks: GitleaksOptions | null): Promise<GitleaksCommand | null> {
  if (!leaks) return null
  try {
    // the plugin's own gitleaks folder: never the scanned project, and there on every Claude Code version
    const workdir = `${$.plugin.root}/gitleaks`
    const probe = await $.process.run([leaks.binary, 'version'], { cwd: workdir, timeoutMs: GITLEAKS_PROBE_TIMEOUT_MS })
    if (probe.exitCode !== 0) throw new Error(`exit code ${probe.exitCode}`)
    return { binary: leaks.binary, config: leaks.config || `${workdir}/redact.toml`, workdir }
  } catch {
    $.ui.status('redact: gitleaks unavailable, built-in rules only')
    $.ui.log(`gitleaks did not start (${leaks.binary}), so only the built-in rules scan until the next reload`)
    return null
  }
}

// One gitleaks run over all texts of a row. Throws when gitleaks fails or skips the input, so the
// caller can fail closed.
async function gitleaksHits($: EngineInterface, command: GitleaksCommand | null, texts: readonly string[], off: ReadonlySet<string>): Promise<ExtraHits> {
  if (!command || allGitleaksOff(off) || texts.every(t => t === '')) return () => []
  if (await $.fs.exists(`${command.workdir}/.gitleaksignore`)) throw new Error('a .gitleaksignore file appeared in the gitleaks workdir')
  const canaries = newCanaries()
  const stdin = gitleaksStdin(texts, canaries)
  const r = await $.process.run(gitleaksArgv(command), { cwd: command.workdir, stdin, timeoutMs: GITLEAKS_TIMEOUT_MS })
  // the messages name the failure only: gitleaks output may quote the scanned text
  if (r.exitCode !== 0) throw new Error(`gitleaks exited with code ${r.exitCode}`)
  if (r.isStdoutTruncated) throw new Error('the gitleaks report was cut off')
  const located = locate(texts, withoutCanaries(parseReport(r.stdout), canaries), off)
  const byText = new Map<string, Hit[]>()
  texts.forEach((t, i) => byText.set(t, [...(byText.get(t) ?? []), ...located[i]!]))
  return t => byText.get(t) ?? []
}

// Under 'same-file', a placeholder is restored only into a file that already holds its value, so a
// prompt injection cannot have a hidden value written somewhere new (a tracked file, a public folder).
async function refusal($: EngineInterface, scope: Restore, path: string, content: string, v: Record<string, string>): Promise<string | undefined> {
  if (scope === 'anywhere') return undefined
  const wanted = [...new Set(content.match(PLACEHOLDER) ?? [])].filter(p => v[p] !== undefined)
  if (wanted.length === 0) return undefined
  const current = await readTarget($, path)
  const notebook = path.endsWith('.ipynb')
  const foreign = wanted.filter(p => !holds(current, v[p]!, notebook))
  if (foreign.length === 0) return undefined
  return `redact did not restore ${foreign.join(', ')} into ${path}: values are restored only into a file that already holds them. Ask the person to put the value there themselves.`
}

export const register: Register = (on, options) => {
  const cfg = settings(options)
  const scope = restoreScope(options)
  const leaks = gitleaksOptions(options)
  resolvedGitleaks = undefined
  const NOTE = note(scope)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({ name: 'redact', description: 'Show what redact hid in this session' })
    return started
  })

  // The typed prompt is scrubbed before the turn starts, so the on-screen echo
  // and the command args hold the placeholder. The engine's queue record is
  // written earlier in the headless path and is out of reach (see README).
  on('prompt.submit', async ($, e, next) => {
    const s = await ensureSalt($)
    let extra: readonly Hit[] = []
    try {
      extra = (await gitleaksHits($, await resolveGitleaks($, leaks), [e.text], cfg.off))(e.text)
    } catch {
      // the prompt row passes session.append next, which scans it again and fails closed there
    }
    const r = redactText(e.text, s, cfg, extra)
    if (r.hits.length === 0) return next(e)
    await remember($, r.pairs, tally(r.hits), cfg, 'your prompt')
    return next({ ...e, text: r.text })
  })

  on('session.append', async ($, e, next) => {
    const s = await ensureSalt($)
    const extra = await gitleaksHits($, await resolveGitleaks($, leaks), textsOf(e.message.content), cfg.off)
    const r = redactBlocks(e.message.content, s, cfg, extra)
    if (r.hits.length === 0) return next(e)
    await remember($, r.pairs, tally(r.hits), cfg, where(e))
    return next({ ...e, message: { ...e.message, content: r.blocks } })
  }).catch(($, e, next) => {
    if (next.called) return next(e)
    $.ui.log(`scanning failed, so this row was withheld from the model (${where(e)})`)
    return next({ ...e, message: { ...e.message, content: withhold(e.message.content) } })
  })

  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const v = await read($, vault)
    if (e.tool === 'Edit') {
      const deny = await refusal($, scope, e.file_path, e.new_string, v)
      if (deny) return { deny }
      const o = restore(e.old_string, v)
      const n = restore(e.new_string, v)
      if (o.n + n.n === 0) return next(e)
      await update($, restored, k => k + o.n + n.n)
      return next({ ...e, old_string: o.text, new_string: n.text })
    }
    if (e.tool === 'Write') {
      const deny = await refusal($, scope, e.file_path, e.content, v)
      if (deny) return { deny }
      const c = restore(e.content, v)
      if (c.n === 0) return next(e)
      await update($, restored, k => k + c.n)
      return next({ ...e, content: c.text })
    }
    if (e.tool === 'NotebookEdit') {
      const deny = await refusal($, scope, e.notebook_path, e.new_source, v)
      if (deny) return { deny }
      const c = restore(e.new_source, v)
      if (c.n === 0) return next(e)
      await update($, restored, k => k + c.n)
      return next({ ...e, new_source: c.text })
    }
    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'redact failed while checking placeholders in this edit' }))

  on('prompt.section', { name: 'env_info_simple' }, async ($, e, next) => {
    const r = await next(e)
    return { text: r.text ? `${r.text}\n\n${NOTE}` : NOTE }
  })

  on('command.run', { command: 'redact' }, async $ => {
    const c = await read($, counts)
    const k = await read($, restored)
    const total = Object.values(c).reduce((a, b) => a + b, 0)
    const run = await resolveGitleaks($, leaks)
    const detector = !leaks ? '' : run ? ' Gitleaks scans alongside the built-in rules.' : ' Gitleaks is unavailable, so only the built-in rules scan.'
    const restoring = scope === 'same-file' ? ' Placeholders are restored only into files that already hold the value.' : ''
    const rules = cfg.pii ? 'secrets and PII' : 'secrets only (set pii to true for email, phone, cards, national ids)'
    if (total === 0) return { text: `nothing hidden yet this session. Scanning ${rules}.${detector}${restoring}` }
    return { text: `hid ${total} values this session (${describe(c)}); restored ${k} placeholders inside Edit, Write and NotebookEdit arguments. Scanning ${rules}.${detector}${restoring}` }
  })
}
