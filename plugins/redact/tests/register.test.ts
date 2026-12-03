import { describe, expect, test, type Engine } from 'claude-code/testing'
import type { CommandRunInput, On, SessionStartInput } from 'claude-code'

// The session.append path is not in this file: on Claude Code 2.1.288 the kit
// cannot answer session.append beneath the plugins (every answer must follow a
// next, and a test stub has nothing beneath it). scrub.test.ts covers the
// rewrite itself; the headless probe in the README covers the hook end to end.

const start: SessionStartInput = { surface: 'terminal', isInteractive: true, cwd: '/work' }
const run: CommandRunInput = {
  command: 'redact', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
}
const UNKNOWN = '[REDACTED:AWS_KEY#00000000]'

describe('register', () => {
  test('registers /redact on session.start', async ($, on) => {
    const names: string[] = []
    on('command.register', ($, e) => { names.push(e.name); return { value: { command: e.name } } })
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    await $.session.start(start)
    expect(names).toEqual(['redact'])
  })

  test('/redact says nothing was hidden in a fresh session, secrets only', async ($, on) => {
    on('ui.log', () => ({ value: undefined }))
    expect((await $.command.run(run)).text).toBe('nothing hidden yet this session. Scanning secrets only (set pii to true for email, phone, cards, national ids).')
  })

  test('/redact names PII scanning when the option is on', { options: { pii: true } }, async ($, on) => {
    on('ui.log', () => ({ value: undefined }))
    expect((await $.command.run(run)).text).toBe('nothing hidden yet this session. Scanning secrets and PII.')
  })

  test('Edit, Write and NotebookEdit pass through unchanged when no placeholder is known', async ($, on) => {
    const seen: string[] = []
    on('tool.call', { tool: 'Edit' }, ($, e) => { seen.push(e.old_string, e.new_string); return { result: 'ok' } })
    on('tool.call', { tool: 'Write' }, ($, e) => { seen.push(e.content); return { result: 'ok' } })
    on('tool.call', { tool: 'NotebookEdit' }, ($, e) => { seen.push(e.new_source); return { result: 'ok' } })
    await $.tool.call({ tool: 'Edit', file_path: '/work/.env', old_string: `A=${UNKNOWN}`, new_string: `B=${UNKNOWN}` })
    await $.tool.call({ tool: 'Write', file_path: '/work/x', content: `C=${UNKNOWN}` })
    await $.tool.call({ tool: 'NotebookEdit', notebook_path: '/work/n.ipynb', new_source: `D=${UNKNOWN}` })
    expect(seen).toEqual([`A=${UNKNOWN}`, `B=${UNKNOWN}`, `C=${UNKNOWN}`, `D=${UNKNOWN}`])
    expect((await $.command.run(run)).text).toMatch(/^nothing hidden yet/)
  })

  test('Bash is never touched', async ($, on) => {
    const seen: string[] = []
    on('tool.call', { tool: 'Bash' }, ($, e) => { seen.push(e.command); return { result: 'ok' } })
    await $.tool.call({ tool: 'Bash', command: `echo ${UNKNOWN}` })
    expect(seen).toEqual([`echo ${UNKNOWN}`])
  })

  test('the standing note is appended to the env section and stands alone when core omits it', async ($, on) => {
    on('prompt.section', ($, e) => ({ text: e.text }))
    const r = await $.prompt.section({ name: 'env_info_simple', text: 'Working directory: /work' })
    expect(r.text).toMatch(/^Working directory: \/work\n\nRedaction notice: /)
    const empty = await $.prompt.section({ name: 'env_info_simple', text: null })
    expect(empty.text).toMatch(/^Redaction notice: /)
    const other = await $.prompt.section({ name: 'memory', text: 'untouched' })
    expect(other.text).toBe('untouched')
  })

  test('gate: no model call and no tool approval while the mod runs', async ($, on) => {
    let model = 0
    on('model.complete', () => { model += 1; return { deny: 'gate' } })
    on('model.fork', () => { model += 1; return { deny: 'gate' } })
    on('tool.call', { tool: 'Write' }, () => ({ result: 'ok' }))
    on('ui.log', () => ({ value: undefined }))
    await $.tool.call({ tool: 'Write', file_path: '/work/x', content: UNKNOWN })
    await $.command.run(run)
    expect(model).toBe(0)
  })
})

describe('prompt.submit', () => {
  const KEY = 'AKIAQ4ZKX7TR2MDPLW5B'
  const ONE = /\[REDACTED:AWS_KEY#[0-9a-f]{8}\]/
  function submitStub(on: On) {
    const sent: string[] = []
    const lines: string[] = []
    on('prompt.submit', ($, e) => { sent.push(e.text); return { text: e.text } })
    on('ui.log', ($, e) => { lines.push(e.text); return { value: undefined } })
    return { sent, lines }
  }

  test('a key typed in the prompt is replaced before the engine queues it, and the line says so', async ($, on) => {
    const { sent, lines } = submitStub(on)
    await $.prompt.submit({ text: `my key is ${KEY} keep it`, origin: { kind: 'composer' }, wait: false })
    expect(sent).toEqual([expect.stringMatching(/^my key is \[REDACTED:AWS_KEY#[0-9a-f]{8}\] keep it$/)])
    expect(lines).toEqual(['hid 1 AWS_KEY in your prompt'])
  })

  test('a clean prompt passes through as the same text with no line', async ($, on) => {
    const { sent, lines } = submitStub(on)
    await $.prompt.submit({ text: 'rename the function', origin: { kind: 'composer' }, wait: false })
    expect(sent).toEqual(['rename the function'])
    expect(lines).toEqual([])
  })

  test('Edit gets the real value back for a placeholder the prompt created; Bash does not', async ($, on) => {
    const { sent } = submitStub(on)
    const edits: string[] = []
    const shells: string[] = []
    on('tool.call', { tool: 'Edit' }, ($, e) => { edits.push(e.old_string, e.new_string); return { result: 'ok' } })
    on('tool.call', { tool: 'Bash' }, ($, e) => { shells.push(e.command); return { result: 'ok' } })
    await $.prompt.submit({ text: `SECRET=${KEY}`, origin: { kind: 'composer' }, wait: false })
    const p = sent[0]?.match(ONE)?.[0]
    if (!p) throw new Error('no placeholder in the submitted prompt')
    await $.tool.call({ tool: 'Edit', file_path: '/work/.env', old_string: `SECRET=${p}`, new_string: `# moved\nSECRET=${p}` })
    await $.tool.call({ tool: 'Bash', command: `echo ${p}` })
    expect(edits).toEqual([`SECRET=${KEY}`, `# moved\nSECRET=${KEY}`])
    expect(shells).toEqual([`echo ${p}`])
    expect((await $.command.run({ command: 'redact', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })).text)
      .toBe('hid 1 values this session (1 AWS_KEY); restored 2 placeholders inside Edit, Write and NotebookEdit arguments. Scanning secrets only (set pii to true for email, phone, cards, national ids).')
  })

  test('with pii on, an email in the prompt is hidden; off by default', { options: { pii: true } }, async ($, on) => {
    const { sent } = submitStub(on)
    await $.prompt.submit({ text: 'mail jane.doe@example.com now', origin: { kind: 'composer' }, wait: false })
    expect(sent).toEqual([expect.stringMatching(/^mail \[REDACTED:EMAIL#[0-9a-f]{8}\] now$/)])
  })

  test('quiet keeps the line off', { options: { quiet: true } }, async ($, on) => {
    const { sent, lines } = submitStub(on)
    await $.prompt.submit({ text: KEY, origin: { kind: 'composer' }, wait: false })
    expect(sent).toEqual([expect.stringMatching(ONE)])
    expect(lines).toEqual([])
  })
})

describe('restore scope', () => {
  const SAME_FILE = { options: { restore: 'same-file' } }
  const cat = (...parts: string[]): string => parts.join('')
  const KEY = cat('AK', 'IAZ7Q2M4X6V3B5N7K2')

  // The kit wants every stub registered before the first $ call: stub first, then hide the key.
  function promptStub(on: On): string[] {
    const sent: string[] = []
    on('prompt.submit', ($, e) => { sent.push(e.text); return { text: e.text } })
    on('ui.log', () => ({ value: undefined }))
    return sent
  }

  async function hideKey($: Engine, sent: string[]): Promise<string> {
    await $.prompt.submit({ text: KEY, origin: { kind: 'composer' }, wait: false })
    const p = sent[0]?.match(/\[REDACTED:AWS_KEY#[0-9a-f]{8}\]/)?.[0]
    if (!p) throw new Error('no placeholder in the submitted prompt')
    return p
  }

  test('same-file refuses to write a hidden value into a file that does not hold it', SAME_FILE, async ($, on) => {
    const sent = promptStub(on)
    const writes: string[] = []
    on('tool.call', { tool: 'Write' }, ($, e) => { writes.push(e.content); return { result: 'ok' } })
    on('fs.read', () => ({ deny: 'ENOENT' }))
    const p = await hideKey($, sent)
    const r = await $.tool.call({ tool: 'Write', file_path: '/work/public/config.js', content: `key = '${p}'` })
    expect(r.deny).toMatch(/^redact did not restore \[REDACTED:AWS_KEY#[0-9a-f]{8}\] into \/work\/public\/config\.js/)
    expect(writes).toEqual([])
  })

  test('same-file restores into a file that already holds the value', SAME_FILE, async ($, on) => {
    const sent = promptStub(on)
    const writes: string[] = []
    on('tool.call', { tool: 'Write' }, ($, e) => { writes.push(e.content); return { result: 'ok' } })
    on('fs.read', () => ({ value: `AWS_KEY=${KEY}\n` }))
    on('fs.stat', () => ({ value: { kind: 'file', size: 64, mtimeMs: 0, isLink: false } }))
    const p = await hideKey($, sent)
    await $.tool.call({ tool: 'Write', file_path: '/work/.env', content: `# rotated soon\nAWS_KEY=${p}\n` })
    expect(writes).toEqual([`# rotated soon\nAWS_KEY=${KEY}\n`])
  })

  test('same-file refuses a target that is not a regular file, without reading it', SAME_FILE, async ($, on) => {
    const sent = promptStub(on)
    let reads = 0
    on('tool.call', { tool: 'Write' }, () => ({ result: 'ok' }))
    on('fs.stat', () => ({ value: { kind: 'other', size: 0, mtimeMs: 0, isLink: false } }))
    on('fs.read', () => { reads += 1; return { value: KEY } })
    const p = await hideKey($, sent)
    const r = await $.tool.call({ tool: 'Write', file_path: '/work/fifo', content: p })
    expect(r.deny).toMatch(/^redact did not restore/)
    expect(reads).toBe(0)
  })

  test('same-file finds a value a notebook stores JSON-escaped', SAME_FILE, async ($, on) => {
    const sent = promptStub(on)
    const sources: string[] = []
    on('tool.call', { tool: 'NotebookEdit' }, ($, e) => { sources.push(e.new_source); return { result: 'ok' } })
    on('fs.stat', () => ({ value: { kind: 'file', size: 64, mtimeMs: 0, isLink: false } }))
    on('fs.read', () => ({ value: JSON.stringify({ cells: [{ source: [`key = "${KEY}"\n`] }] }) }))
    const p = await hideKey($, sent)
    await $.tool.call({ tool: 'NotebookEdit', notebook_path: '/work/n.ipynb', new_source: `key = "${p}"` })
    expect(sources).toEqual([`key = "${KEY}"`])
  })

  test('/redact names the same-file rule only when it is on', SAME_FILE, async ($, on) => {
    on('ui.log', () => ({ value: undefined }))
    expect((await $.command.run(run)).text).toMatch(/Placeholders are restored only into files that already hold the value\.$/)
  })

  test('by default a placeholder is restored into any file, as before', async ($, on) => {
    const sent = promptStub(on)
    const writes: string[] = []
    on('tool.call', { tool: 'Write' }, ($, e) => { writes.push(e.content); return { result: 'ok' } })
    const p = await hideKey($, sent)
    await $.tool.call({ tool: 'Write', file_path: '/work/new.env', content: `AWS_KEY=${p}` })
    expect(writes).toEqual([`AWS_KEY=${KEY}`])
  })
})

describe('gitleaks', () => {
  const cat = (...parts: string[]): string => parts.join('')
  const WEAK = cat('Sunrise', '01')
  const LEAKS = { gitleaks: true }

  type Run = { argv: readonly string[]; cwd?: string; stdin?: string }

  // Stubs the host for a gitleaks run: the .gitleaksignore check, the version probe and the scan.
  // `skipped` leaves the canaries out of the report, as gitleaks does when it skips its input.
  function host(on: On, scan: (stdin: string) => { exitCode?: number; stdout?: string; skipped?: boolean } = () => ({ exitCode: 0, stdout: '[]' })) {
    const runs: Run[] = []
    const sent: string[] = []
    const lines: string[] = []
    const status: Array<string | undefined> = []
    on('fs.exists', () => ({ value: false }))
    on('process.run', ($, e) => {
      runs.push({ argv: e.argv, cwd: e.init?.cwd, stdin: e.init?.stdin })
      const base = { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
      if (e.argv[1] === 'version') return { value: base }
      const stdin = e.init?.stdin ?? ''
      const { skipped, ...result } = { ...base, ...scan(stdin) }
      // gitleaks reports the canary tokens the mod writes before and after the texts
      const canaries = [...stdin.matchAll(/^redact canary (\S+)$/gm)].map((m) => ({ RuleID: 'github-pat', Secret: m[1], Match: m[1], StartLine: 1, EndLine: 1 }))
      const stdout = result.exitCode === 0 && !skipped ? JSON.stringify([...JSON.parse(result.stdout || '[]'), ...canaries]) : result.stdout
      return { value: { ...result, stdout } }
    })
    on('prompt.submit', ($, e) => { sent.push(e.text); return { text: e.text } })
    on('ui.log', ($, e) => { lines.push(e.text); return { value: undefined } })
    on('ui.status', ($, e) => { status.push(e.text); return { value: undefined } })
    return { runs, sent, lines, status }
  }

  const finding = (secret: string) => JSON.stringify([{ RuleID: 'kv-secret', Secret: secret, Match: `password: ${secret}`, StartLine: 2, EndLine: 2 }])
  const submit = ($: Engine, text: string) =>
    $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false })

  test('off by default: no process is started', async ($, on) => {
    const { runs, sent } = host(on)
    await submit($, `password: ${WEAK}`)
    expect(runs).toEqual([])
    expect(sent).toEqual([`password: ${WEAK}`])
  })

  test('on: a value gitleaks finds and the built-in rules miss is hidden', { options: LEAKS }, async ($, on) => {
    const { runs, sent, lines } = host(on, (stdin) => ({ stdout: stdin.includes(WEAK) ? finding(WEAK) : '[]' }))
    await submit($, `password: ${WEAK}`)
    expect(sent).toEqual([expect.stringMatching(/^password: \[REDACTED:KV_SECRET#[0-9a-f]{8}\]$/)])
    expect(lines).toEqual(['hid 1 KV_SECRET in your prompt'])
    const scanRun = runs.find((r) => r.argv[1] === 'stdin')
    expect(scanRun?.cwd).toMatch(/\/gitleaks$/)
    expect(scanRun?.argv[scanRun.argv.indexOf('--gitleaks-ignore-path') + 1]).toBe(scanRun?.cwd)
    expect(scanRun?.stdin).toMatch(new RegExp(`^redact canary ghp_\\w{36}\\npassword: ${WEAK}\\nredact canary ghp_\\w{36}\\n$`))
    expect(scanRun?.argv).toContain('--ignore-gitleaks-allow')
    expect(scanRun?.argv[scanRun.argv.indexOf('--config') + 1]).toMatch(/\/gitleaks\/redact\.toml$/)
  })

  test('on: the binary path and rules file options are passed through', { options: { ...LEAKS, gitleaksPath: '/opt/gitleaks', gitleaksRules: '/etc/rules.toml' } }, async ($, on) => {
    const { runs } = host(on)
    await submit($, 'hello')
    expect(runs.map((r) => r.argv[0])).toEqual(['/opt/gitleaks', '/opt/gitleaks'])
    const scanRun = runs.find((r) => r.argv[1] === 'stdin')
    expect(scanRun?.argv[scanRun.argv.indexOf('--config') + 1]).toBe('/etc/rules.toml')
  })

  test('on: a missing binary warns once and the built-in rules still scan', { options: LEAKS }, async ($, on) => {
    const lines: string[] = []
    const status: Array<string | undefined> = []
    const sent: string[] = []
    on('process.run', () => ({ deny: 'gitleaks: not found' }))
    on('prompt.submit', ($, e) => { sent.push(e.text); return { text: e.text } })
    on('ui.log', ($, e) => { lines.push(e.text); return { value: undefined } })
    on('ui.status', ($, e) => { status.push(e.text); return { value: undefined } })
    const key = cat('AK', 'IAZ7Q2M4X6V3B5N7K2')
    await submit($, `a ${key}`)
    await submit($, `b ${key}`)
    expect(sent).toEqual([expect.stringMatching(/^a \[REDACTED:AWS_KEY#/), expect.stringMatching(/^b \[REDACTED:AWS_KEY#/)])
    expect(lines.filter((l) => l.startsWith('gitleaks did not start'))).toHaveLength(1)
    expect(status).toEqual(['redact: gitleaks unavailable, built-in rules only'])
    expect((await $.command.run(run)).text).toMatch(/Gitleaks is unavailable, so only the built-in rules scan\.$/)
  })

  test('on: a failing scan of a prompt falls back to the built-in rules', { options: LEAKS }, async ($, on) => {
    const { sent } = host(on, () => ({ exitCode: 2, stdout: '' }))
    await submit($, `password: ${WEAK}`)
    expect(sent).toEqual([`password: ${WEAK}`])
  })

  test('on: a report without the canaries means gitleaks skipped the input; the prompt falls back to the built-in rules', { options: LEAKS }, async ($, on) => {
    const { sent, runs } = host(on, () => ({ stdout: '[]', skipped: true }))
    await submit($, `password: ${WEAK}`)
    expect(runs.some((r) => r.argv[1] === 'stdin')).toBe(true)
    expect(sent).toEqual([`password: ${WEAK}`])
  })

  test('on: off with gitleaks starts no scan', { options: { ...LEAKS, off: 'gitleaks' } }, async ($, on) => {
    const { runs } = host(on)
    await submit($, `password: ${WEAK}`)
    expect(runs.filter((r) => r.argv[1] === 'stdin')).toEqual([])
  })

  test('on: /redact says gitleaks scans alongside the built-in rules', { options: LEAKS }, async ($, on) => {
    host(on)
    expect((await $.command.run(run)).text).toMatch(/Gitleaks scans alongside the built-in rules\.$/)
  })
})
