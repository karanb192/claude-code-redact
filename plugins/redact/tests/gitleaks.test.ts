import { describe, expect, test } from 'claude-code/testing'
import { FIRST_TEXT_LINE, MIN_SECRET_LENGTH, allGitleaksOff, gitleaksArgv, gitleaksStdin, keyNameOf, labelFor, locate, newCanaries, parseReport, plausibleContextValue, plausibleGenericValue, secretNamedKey, withoutCanaries, type Finding } from '../hooks/gitleaks'
import { scan, type Hit } from '../hooks/rules'

// Fixtures are joined from parts so secret scanners never see a whole token in the source file.
const cat = (...parts: string[]): string => parts.join('')
const TOKEN = cat('tok_', 'Vq7Lm2Xp9Rk4Ws8Tz3')
const WEAK = cat('Sunrise', '01')

// line numbers are those of gitleaksStdin: the head canary is line 1, the first text starts at line 2
const finding = (over: Partial<Finding> = {}): Finding => ({ rule: 'acme-token', secret: TOKEN, match: TOKEN, startLine: FIRST_TEXT_LINE, endLine: FIRST_TEXT_LINE, ...over })
const report = (...findings: object[]): string => JSON.stringify(findings)
const entry = (f: Finding): object => ({ RuleID: f.rule, Secret: f.secret, StartLine: f.startLine, EndLine: f.endLine, Match: f.match, Fingerprint: 'x' })

describe('gitleaksArgv', () => {
  test('pins the config, the ignore path and gitleaks:allow, and reports JSON on stdout with exit code 0', () => {
    const argv = gitleaksArgv({ binary: '/usr/bin/gitleaks', config: '/p/redact.toml', workdir: '/data' })
    expect(argv.slice(0, 2)).toEqual(['/usr/bin/gitleaks', 'stdin'])
    const flag = (name: string): string | undefined => argv[argv.indexOf(name) + 1]
    expect(flag('--config')).toBe('/p/redact.toml')
    expect(flag('--gitleaks-ignore-path')).toBe('/data')
    expect(flag('--report-format')).toBe('json')
    expect(flag('--report-path')).toBe('-')
    expect(flag('--exit-code')).toBe('0')
    expect(argv).toContain('--ignore-gitleaks-allow')
  })
})

describe('parseReport', () => {
  test('reads rule, secret and lines from each entry', () => {
    expect(parseReport(report(entry(finding({ startLine: 2, endLine: 3 }))))).toEqual([finding({ startLine: 2, endLine: 3 })])
    expect(parseReport('[]')).toEqual([])
  })

  test('throws on output that is not a report, so the row fails closed', () => {
    expect(() => parseReport('')).toThrow()
    expect(() => parseReport('{"RuleID":"x"}')).toThrow(/not a JSON array/)
    expect(() => parseReport(report({ RuleID: 'x', Secret: 1, StartLine: 1, EndLine: 1 }))).toThrow(/unexpected shape/)
    expect(() => parseReport('[null]')).toThrow(/unexpected shape/)
  })
})

describe('labelFor', () => {
  test('turns a rule id into a placeholder label', () => {
    expect(labelFor('github-pat')).toBe('GITHUB_PAT')
    expect(labelFor('kv-secret')).toBe('KV_SECRET')
    expect(labelFor('--')).toBe('GITLEAKS')
    expect(labelFor('a'.repeat(100))).toHaveLength(64)
  })
})

describe('value checks', () => {
  test('keep real-looking values, weak passwords included', () => {
    for (const v of [WEAK, TOKEN, cat('hunter', '2!x')]) {
      expect(plausibleGenericValue(v), v).toBe(true)
      expect(plausibleContextValue(v), v).toBe(true)
    }
  })

  test('drop type annotations, references and placeholders', () => {
    for (const v of ['string', 'number[]', 'string?', 'readonly', 'None', 'yes', 'getToken()', '$(cat', '$DB_PASS', '${DB_PASS}', '<token>', 'changeme']) {
      expect(plausibleGenericValue(v), v).toBe(false)
      expect(plausibleContextValue(v), v).toBe(false)
    }
  })

  test('a member chain is code under a key name, but a value after -p or in a cookie', () => {
    for (const v of ['this.password', 'req.body.pwd', cat('Zq2', '.N9')]) {
      expect(plausibleGenericValue(v), v).toBe(false)
      expect(plausibleContextValue(v), v).toBe(true)
    }
  })
})

describe('key names', () => {
  test('the key name is what precedes : or =, without line number, export, dash or quotes', () => {
    expect(keyNameOf('DB_PASSWORD=x')).toBe('db_password')
    expect(keyNameOf('   12\texport API_TOKEN=x')).toBe('api_token')
    expect(keyNameOf('  - "share_pass": x')).toBe('share_pass')
    expect(keyNameOf('<bash-stdout>pass: x')).toBe('pass')
  })

  test('a secret word must end a word of the key name', () => {
    for (const k of ['db_password', 'pass', 'share_pass', 'job_secret_value', 'xtoken', 'masterkey', 'service_api_key', 'report-token', 'refresh_token', 'salt', 'keystorepassword', 'password2']) {
      expect(secretNamedKey(k), k).toBe(true)
    }
    for (const k of ['passenger_backend', 'tokenizer.model', 'secrets', 'trusted_keys', 'passed_steps', 'secretary', 'authors', 'authorize_url', 'tokens', 'passes']) {
      expect(secretNamedKey(k), k).toBe(false)
    }
  })

  test('a key-named finding under a name that is not secret is dropped', () => {
    expect(locate(['TRUSTED_KEYS=ABCDEF0123456789'], [finding({ rule: 'generic-api-key', secret: 'ABCDEF0123456789', match: 'TRUSTED_KEYS=ABCDEF0123456789' })])).toEqual([[]])
    expect(locate([`DB_PASS=${WEAK}`], [finding({ rule: 'kv-secret', secret: WEAK, match: `DB_PASS=${WEAK}` })])[0]).toHaveLength(1)
  })
})

describe('stdin and canaries', () => {
  test('the texts sit between two canary lines, the first text on line 2', () => {
    const canaries = newCanaries()
    const stdin = gitleaksStdin(['a', 'b\nc'], canaries)
    expect(stdin).toBe(`redact canary ${canaries.head}\na\nb\nc\nredact canary ${canaries.tail}\n`)
    expect(stdin.split('\n')[FIRST_TEXT_LINE - 1]).toBe('a')
  })

  test('canaries are fresh, token-shaped and distinct', () => {
    const a = newCanaries()
    const b = newCanaries()
    for (const c of [a.head, a.tail, b.head]) expect(c).toMatch(/^ghp_[A-Za-z0-9]{36}$/)
    expect(new Set([a.head, a.tail, b.head, b.tail]).size).toBe(4)
  })

  test('both canaries reported: they are dropped and the rest is kept', () => {
    const canaries = newCanaries()
    const head = finding({ rule: 'github-pat', secret: canaries.head, startLine: 1, endLine: 1 })
    const tail = finding({ rule: 'github-pat', secret: canaries.tail, startLine: 9, endLine: 9 })
    expect(withoutCanaries([head, finding(), tail], canaries)).toEqual([finding()])
  })

  test('a missing canary means gitleaks skipped the input: it throws, so the row fails closed', () => {
    const canaries = newCanaries()
    const head = finding({ rule: 'github-pat', secret: canaries.head, startLine: 1, endLine: 1 })
    expect(() => withoutCanaries([], canaries)).toThrow(/canaries/)
    expect(() => withoutCanaries([head, finding()], canaries)).toThrow(/canaries/)
  })

  test('off with gitleaks skips the run', () => {
    expect(allGitleaksOff(new Set(['gitleaks']))).toBe(true)
    expect(allGitleaksOff(new Set(['gitleaks:kv-secret']))).toBe(false)
  })
})

describe('locate', () => {
  test('finds the value on the lines gitleaks reported, in the right text', () => {
    // text 0 is line 2, text 1 is line 3, text 2 is line 4
    const texts = [`a ${TOKEN} b ${TOKEN}`, 'clean', `c ${TOKEN}`]
    const hits = locate(texts, [finding({ startLine: 2, endLine: 2 }), finding({ startLine: 4, endLine: 4 })])
    expect(hits.map((h) => h.map((x) => [x.start, x.end]))).toEqual([
      [[2, 2 + TOKEN.length], [5 + TOKEN.length, 5 + 2 * TOKEN.length]],
      [],
      [[2, 2 + TOKEN.length]],
    ])
    expect(hits[0]![0]).toMatchObject({ id: 'gitleaks:acme-token', label: 'ACME_TOKEN', kind: 'secret', value: TOKEN })
  })

  test('a value not on its reported lines hides those lines, even when it occurs elsewhere', () => {
    // line 2 holds the value as is; gitleaks also found it decoded on line 3, where it is not as is
    const texts = [`plain ${TOKEN}\nwrapped QUJDREVG`]
    const hits = locate(texts, [finding({ startLine: 2, endLine: 2 }), finding({ startLine: 3, endLine: 3 })])
    expect(hits[0]!.map((h) => h.id)).toEqual(['gitleaks:acme-token', 'gitleaks:acme-token-line'])
    expect(hits[0]![1]).toMatchObject({ value: 'wrapped QUJDREVG' })
  })

  test('reported lines map onto the right text across the join', () => {
    // text 0 is lines 2-3, text 1 is lines 4-6
    const texts = ['one\ntwo', 'APP_KEY=base64:QUJD\nfour\nfive']
    const hits = locate(texts, [finding({ secret: 'decoded-not-in-text', startLine: 4, endLine: 4 })])
    expect(hits[0]).toEqual([])
    expect(hits[1]).toEqual([{ id: 'gitleaks:acme-token-line', label: 'ACME_TOKEN', kind: 'secret', start: 0, end: 19, value: 'APP_KEY=base64:QUJD' }])
  })

  test(`a value shorter than ${MIN_SECRET_LENGTH} characters hides its line`, () => {
    const hits = locate(['pin: ab', 'ab ab ab'], [finding({ secret: 'ab' })])
    expect(hits).toEqual([[{ id: 'gitleaks:acme-token-line', label: 'ACME_TOKEN', kind: 'secret', start: 0, end: 7, value: 'pin: ab' }], []])
  })

  test('generic rules drop values that read as code; off skips one rule or all of them', () => {
    expect(locate(['password: string'], [finding({ rule: 'kv-secret', secret: 'string', match: 'password: string' })])).toEqual([[]])
    expect(locate([`password: ${WEAK}`], [finding({ rule: 'kv-secret', secret: WEAK, match: `password: ${WEAK}` })])[0]).toHaveLength(1)
    expect(locate([TOKEN], [finding()], new Set(['gitleaks:acme-token']))).toEqual([[]])
    expect(locate([TOKEN], [finding()], new Set(['gitleaks']))).toEqual([[]])
  })
})

describe('scan with extra hits', () => {
  const extra = (text: string, value: string, id = 'gitleaks:acme-token'): Hit => {
    const start = text.indexOf(value)
    return { id, label: 'ACME_TOKEN', kind: 'secret', start, end: start + value.length, value }
  }

  test('an extra hit is redacted next to the built-in rules', () => {
    const text = `x ${TOKEN} y`
    expect(scan(text, { extra: [extra(text, TOKEN)] })).toEqual([extra(text, TOKEN)])
  })

  test('partly overlapping hits merge into one, so no tail stays visible', () => {
    const text = `key=${TOKEN}-tail`
    const hits = scan(text, { extra: [extra(text, `key=${TOKEN}`), extra(text, `${TOKEN}-tail`)] })
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ start: 0, end: text.length, value: text })
  })

  test('an extra hit inside an existing placeholder is ignored', () => {
    const text = 'v=[REDACTED:SECRET#0123abcd]'
    expect(scan(text, { extra: [extra(text, '0123abcd')] })).toEqual([])
  })

  test('an extra hit over an existing placeholder keeps the parts around it', () => {
    const p = '[REDACTED:SECRET#0123abcd]'
    const text = `a=${p} b=QUJDREVG`
    const hits = scan(text, { extra: [extra(text, text)] })
    expect(hits.map((h) => h.value)).toEqual(['a=', ' b=QUJDREVG'])
  })
})
