// Terminal setup, run by `pnpm start` (and `pnpm run setup`): checks the tools valet needs
// and offers to install the missing ones. Runs installs in this terminal so sudo can ask
// for a password, which the browser UI cannot do.
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { getSettings, pairLabel } from './settings.ts'
import { installCommand, packageManager, toolStatus, TOOLS } from './tools.ts'

const c = { green: '\x1b[32m', red: '\x1b[31m', dim: '\x1b[2m', bold: '\x1b[1m', off: '\x1b[0m' }
const interactive = process.stdin.isTTY && !process.argv.includes('--check')

const settings = getSettings()
// No pairs yet: offer every tool, since we don't know the platforms.
const forAll = settings.profiles.length === 0
const tools = await toolStatus(settings.profiles)
const pm = await packageManager()

console.log(`\n${c.bold}valet setup${c.off}  ${c.dim}package manager: ${pm}${c.off}`)
console.log(
  forAll
    ? `${c.dim}No platform pairs yet: checking every tool. Add pairs in the app under Setup.${c.off}`
    : `${c.dim}Pairs: ${settings.profiles.map((p) => `${p.name} (${pairLabel(p)})`).join(', ')}${c.off}`,
)
for (const t of tools) {
  const mark = t.installed ? `${c.green}✓${c.off}` : t.needed || forAll ? `${c.red}✗${c.off}` : `${c.dim}-${c.off}`
  console.log(`  ${mark} ${t.name.padEnd(20)} ${c.dim}${t.installed ? t.version : t.needed || forAll ? 'missing' : 'not needed for your pairs'}${c.off}`)
}

const missing = tools.filter((t) => !t.installed && (t.needed || forAll))
if (!missing.length) {
  console.log(`${c.green}All tools present.${c.off}\n`)
  process.exit(0)
}

if (!interactive) {
  console.log(`\nMissing: ${missing.map((t) => t.name).join(', ')}. Install with:`)
  for (const t of missing) console.log(`  ${t.installCommand ?? '(no supported package manager: install manually)'}`)
  console.log(`${c.dim}Or run "pnpm run setup" in a terminal.${c.off}\n`)
  process.exit(0)
}

const rl = createInterface({ input: process.stdin, output: process.stdout })
const answer = (await rl.question(`\nInstall ${missing.map((t) => t.name).join(', ')} now? [Y/n] `)).trim().toLowerCase()
rl.close()
if (answer && answer !== 'y' && answer !== 'yes') {
  console.log('Skipped. The app can install them later under Setup > Tools.\n')
  process.exit(0)
}

let failed = 0
for (const t of missing) {
  const cmd = await installCommand(TOOLS.find((d) => d.id === t.id)!)
  if (!cmd) {
    console.log(`${c.red}No install command for ${t.name} with ${pm}. Install it manually.${c.off}`)
    failed++
    continue
  }
  console.log(`\n${c.bold}→ ${t.name}${c.off}  ${c.dim}${t.installCommand}${c.off}`)
  const argv = cmd.shell ? ['sh', '-c', cmd.shell] : cmd.needsSudo ? ['sudo', ...cmd.argv!] : cmd.argv!
  const res = spawnSync(argv[0], argv.slice(1), { stdio: 'inherit' })
  if (res.status !== 0) {
    console.log(`${c.red}${t.name} failed (exit ${res.status}).${c.off}`)
    failed++
  }
}
console.log(failed ? `\n${c.red}${failed} install(s) failed; the app shows what is still missing.${c.off}\n` : `\n${c.green}Done.${c.off}\n`)
