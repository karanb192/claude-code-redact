#!/usr/bin/env node
// Checks the bundled gitleaks rules against plugins/redact/tests/fixtures/gitleaks-cases.json.
// Run from the repo root: node tools/check-gitleaks-rules.mjs [-v]
// Needs gitleaks 8 on PATH (or GITLEAKS=/path/to/gitleaks) and Node 22.18 or later (TypeScript
// type stripping). Every case goes through the mod's own code path: gitleaks with the canaries,
// locate(), then redactText() with the built-in rules. A value to hide that stays visible, or any
// hit on a negative case, fails the run. `claude plugin test` cannot run these: the test kit
// starts no process.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// the hooks import each other without a file extension, as the mod engine allows; Node needs one
register('data:text/javascript,' + encodeURIComponent(`
  export async function resolve(specifier, context, next) {
    try {
      return await next(specifier, context)
    } catch (error) {
      if (specifier.startsWith('.') && !/\\.[cm]?[jt]s$/.test(specifier)) return next(specifier + '.ts', context)
      throw error
    }
  }
`))

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(HERE, '../plugins/redact')
const FIXTURE = path.join(PLUGIN, 'tests/fixtures/gitleaks-cases.json')
const RULES = path.join(PLUGIN, 'gitleaks/redact.toml')
const VERBOSE = process.argv.includes('-v')

const { gitleaksArgv, gitleaksStdin, locate, newCanaries, parseReport, withoutCanaries } =
  await import(pathToFileURL(path.join(PLUGIN, 'hooks/gitleaks.ts')).href)
const { redactText } = await import(pathToFileURL(path.join(PLUGIN, 'hooks/scrub.ts')).href)

const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8'))
const uncut = (s) => s.split(fixture.marker).join('')
const workdir = mkdtempSync(path.join(tmpdir(), 'redact-gitleaks-'))
const command = { binary: process.env.GITLEAKS || 'gitleaks', config: RULES, workdir }
const cfg = { pii: false, quiet: false, off: new Set() }

function redact(text, withGitleaks) {
  if (!withGitleaks) return redactText(text, 'check', cfg)
  const canaries = newCanaries()
  const argv = gitleaksArgv(command)
  const stdout = execFileSync(argv[0], argv.slice(1), { input: gitleaksStdin([text], canaries), cwd: workdir, encoding: 'utf8' })
  return redactText(text, 'check', cfg, locate([text], withoutCanaries(parseReport(stdout), canaries))[0])
}

// 'ok', or why the case fails: a value left visible, or the labels that hit a negative
function verdict(c, r) {
  if (c.hide.length === 0) return r.hits.length === 0 ? 'ok' : `hit ${[...new Set(r.hits.map((h) => h.label))].join('+')}`
  return c.hide.every((v) => !r.text.includes(v)) ? 'ok' : 'visible'
}

const failures = []
let builtinOnly = 0
try {
  for (const raw of fixture.cases) {
    const c = { ...raw, text: uncut(raw.text), hide: raw.hide.map(uncut) }
    const both = verdict(c, redact(c.text, true))
    if (verdict(c, redact(c.text, false)) === 'ok') builtinOnly += 1
    if (both !== 'ok') failures.push(`${c.id}: ${both}`)
    else if (VERBOSE) console.log(`ok  ${c.id}`)
  }
} finally {
  rmSync(workdir, { recursive: true, force: true })
}

const positives = fixture.cases.filter((c) => c.hide.length > 0).length
console.log(`${fixture.cases.length} cases (${positives} to hide, ${fixture.cases.length - positives} negatives)`)
console.log(`built-in rules alone pass ${builtinOnly}; with gitleaks ${fixture.cases.length - failures.length} pass`)
for (const f of failures) console.log(`FAIL ${f}`)
process.exit(failures.length === 0 ? 0 : 1)
