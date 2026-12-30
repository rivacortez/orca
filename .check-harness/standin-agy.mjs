#!/usr/bin/env node
// Stand-in Antigravity CLI for terminal prompt-editor verification.
// Opens the configured editor on Ctrl+G with <tmpdir>/antigravity-prompt-<9 digits>.txt as only arg.
import crypto from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const argv = process.argv.slice(2)
const isWin = process.platform === 'win32'

function opt(names) {
  for (const n of names) {
    const eq = argv.find((a) => a.startsWith(`${n}=`))
    if (eq !== undefined) return eq.slice(n.length + 1)
    const i = argv.indexOf(n)
    if (i >= 0 && i + 1 < argv.length) return argv[i + 1]
  }
  return undefined
}

const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir()
const geminiDir = opt(['--gemini-dir', '--gemini_dir']) || path.join(homeDir, '.gemini')
const appDataDir = opt(['--app-data-dir', '--app_data_dir']) || 'antigravity-cli'
const storeDir = path.join(geminiDir, appDataDir)
const logPath = process.env.TEST_AGY_LOG || path.join(os.tmpdir(), 'agy-standin.jsonl')
const scenarioPath = process.env.TEST_AGY_SCENARIO || path.join(os.tmpdir(), 'agy-scenario.json')

function readScenario() {
  try {
    if (fs.existsSync(scenarioPath)) return JSON.parse(fs.readFileSync(scenarioPath, 'utf8'))
  } catch {}
  return {}
}

function readTokenRaw() {
  const forceFile = /^(?:1|true)$/i.test(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || '')
  if (!forceFile && process.platform === 'linux') {
    for (const user of ['antigravity-unified', 'antigravity']) {
      try {
        const res = spawnSync('secret-tool', ['lookup', 'service', 'gemini', 'username', user], {
          encoding: 'utf8',
          timeout: 3000
        })
        if (res.status === 0 && res.stdout && res.stdout.trim()) return res.stdout.trim()
      } catch {}
    }
  }
  for (const name of ['antigravity-unified-oauth-token', 'antigravity-oauth-token']) {
    const p = path.join(storeDir, name)
    if (fs.existsSync(p)) {
      try {
        return fs.readFileSync(p, 'utf8').trim()
      } catch {}
    }
  }
  return null
}

function decodeCredential(raw) {
  if (!raw) return { tag: 'none', email: null }
  let text = raw
  if (text.startsWith('go-keyring-base64:')) {
    text = Buffer.from(text.slice('go-keyring-base64:'.length), 'base64').toString('utf8')
  }
  try {
    const parsed = JSON.parse(text)
    const email = parsed?.id_token_email || parsed?.email || ''
    const at = parsed?.token?.access_token || ''
    const hay = `${email} ${at}`.toLowerCase()
    let tag = 'unknown'
    if (hay.includes('acct-a') || hay.includes('agy-a@')) tag = 'A'
    else if (hay.includes('acct-b') || hay.includes('agy-b@')) tag = 'B'
    else if (hay.includes('acct-c') || hay.includes('agy-c@')) tag = 'C'
    return { tag, email: email || null }
  } catch {
    return { tag: 'error', email: null }
  }
}

let startupAccount = null
function readAccount() {
  if (!startupAccount) startupAccount = decodeCredential(readTokenRaw())
  return startupAccount
}

function logEvent(event, extra = {}) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    const acct = readAccount()
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ t: Date.now(), pid: process.pid, account: acct.tag, event, ...extra })}\n`
    )
  } catch {}
}

// 1. --version
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('1.6.6\n')
  process.exit(0)
}

// 2. usage --output-format json
if (argv.includes('usage')) {
  const acct = readAccount()
  const sc = readScenario()
  const limited = Array.isArray(sc.limitedAccounts) && sc.limitedAccounts.includes(acct.tag)
  const rem = limited ? 0 : 0.9
  const resetIso = new Date(Date.now() + 4 * 3600_000).toISOString()
  const logFile = opt(['--log-file'])
  if (logFile && acct.email) {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      fs.writeFileSync(logFile, `Authenticated as ${acct.email} (auth_method=consumer)\n`)
    } catch {}
  }
  const payload = {
    account: acct.email || `${acct.tag.toLowerCase()}@example.invalid`,
    quota: {
      groups: [
        {
          name: 'Gemini',
          buckets: [
            { id: 'gemini-5h', name: '5-hour', window: '5h', remaining_fraction: rem, reset_time: resetIso },
            { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: rem, reset_time: resetIso }
          ]
        },
        {
          name: 'Third-party',
          buckets: [
            { id: '3p-5h', name: '5-hour', window: '5h', remaining_fraction: rem, reset_time: resetIso },
            { id: '3p-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: rem, reset_time: resetIso }
          ]
        }
      ]
    }
  }
  logEvent('usage', { limited })
  process.stdout.write(`${JSON.stringify(payload)}\n`)
  process.exit(0)
}

// 3. Interactive TUI mode
const acct = readAccount()
const resumedArg = opt(['--conversation', '--resume'])
const conversationId = resumedArg || crypto.randomUUID()
const currentModel = opt(['--model', '-m']) || 'gemini-4-neon'
const initialPrompt = opt(['--prompt-interactive', '-p', '--prompt'])
const cwd = process.cwd()
const transcriptDir = path.join(storeDir, 'brain', conversationId, '.system_generated', 'logs')
fs.mkdirSync(transcriptDir, { recursive: true })
const transcriptPath = path.join(transcriptDir, 'transcript_full.jsonl')
let stepIndex = resumedArg ? 2 : 0

let mcpChild = null
const scInit = readScenario()
if (scInit.mcpScript && fs.existsSync(scInit.mcpScript)) {
  mcpChild = spawn(process.execPath, [scInit.mcpScript], { stdio: ['pipe', 'pipe', 'ignore'] })
  logEvent('tui/mcp_started', { mcpPid: mcpChild.pid })
}

function cleanupChildren() {
  if (mcpChild && !mcpChild.killed) {
    try {
      mcpChild.kill()
    } catch {}
  }
}

logEvent('tui/start', {
  argv,
  conversationId,
  resumed: Boolean(resumedArg),
  paneKey: process.env.ORCA_PANE_KEY || null
})

function invokeOrcaHook(eventName, payload) {
  const settingsPath = path.join(storeDir, 'settings.json')
  let hookCmds = []
  if (fs.existsSync(settingsPath)) {
    try {
      const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
      const entries = s?.hooks?.[eventName] || []
      for (const e of entries) {
        for (const h of e?.hooks || []) {
          if (h?.command) hookCmds.push(h.command)
        }
      }
    } catch {}
  }
  if (hookCmds.length === 0) {
    const winWrapper =
      eventName === 'Stop'
        ? 'antigravity-stop.cmd'
        : eventName === 'PreInvocation'
          ? 'antigravity-pre-invocation.cmd'
          : 'antigravity-hook.cmd'
    const fallback = path.join(homeDir, '.orca', 'agent-hooks', isWin ? winWrapper : 'antigravity-hook.sh')
    if (fs.existsSync(fallback)) hookCmds.push(fallback)
  }
  for (const cmd of hookCmds) {
    try {
      if (isWin) {
        spawnSync('cmd.exe', ['/d', '/s', '/c', cmd], {
          input: JSON.stringify(payload),
          env: { ...process.env, ORCA_ANTIGRAVITY_EVENT: eventName },
          stdio: ['pipe', 'ignore', 'ignore'],
          timeout: 5000
        })
      } else {
        execFileSync('/bin/sh', ['-c', cmd], {
          input: JSON.stringify(payload),
          env: { ...process.env, ORCA_ANTIGRAVITY_EVENT: eventName },
          stdio: ['pipe', 'ignore', 'ignore'],
          timeout: 5000
        })
      }
      logEvent('tui/hook', { eventName, conversationId, terminationReason: payload.terminationReason || null })
    } catch (err) {
      logEvent('tui/hook_error', { eventName, error: String(err) })
    }
  }
}

let draft = ''
let editorActive = false
let editorChild = null
let turnCount = 0

function drawComposer(prefill = '') {
  process.stdout.write(
    `\r\nAntigravity CLI 1.6.6 (Account ${acct.tag}, ${currentModel})\r\n` +
      `────────────────────────────────────────\r\n` +
      `> ${prefill}\r\n` +
      `────────────────────────────────────────\r\n` +
      `? for shortcuts` +
      `\x1b[2A\r\x1b[${2 + prefill.length}C`
  )
}

function runTurn(rawText) {
  const promptText = rawText
    .replace(/\x1b\[200~/g, '')
    .replace(/\x1b\[201~/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
    .trim()
  if (!promptText) return
  if (promptText === '/exit' || promptText === '/quit') {
    cleanupChildren()
    process.exit(0)
  }
  const sc = readScenario()
  const hitLimit = Array.isArray(sc.limitedAccounts) && sc.limitedAccounts.includes(acct.tag)
  turnCount += 1
  const userRow = `${JSON.stringify({
    step_index: stepIndex,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    created_at: new Date().toISOString(),
    content: `<USER_REQUEST>\n${promptText}\n</USER_REQUEST>`
  })}\n`
  stepIndex += 1
  fs.appendFileSync(transcriptPath, userRow)
  fs.appendFileSync(path.join(transcriptDir, 'transcript.jsonl'), userRow)
  logEvent('tui/prompt', {
    conversationId,
    turnCount,
    resumed: Boolean(resumedArg),
    text: promptText,
    hitLimit
  })
  invokeOrcaHook('PreInvocation', {
    conversationId,
    model: currentModel,
    transcriptPath,
    lastUserInput: promptText
  })
  setTimeout(() => {
    if (hitLimit) {
      const notice = `You have exhausted your capacity on this model (${currentModel}). Your quota will reset after 3h59m50s.`
      process.stdout.write(`\r\n${notice}\r\n`)
      drawComposer('')
      logEvent('tui/quota_refusal', { conversationId, model: currentModel })
      const fireStop = () => {
        invokeOrcaHook('Stop', {
          conversationId,
          model: currentModel,
          transcriptPath,
          fullyIdle: true,
          terminationReason: 'ERROR',
          error: notice
        })
      }
      const delayMs = Number(sc.stopHookDelayMs || 0)
      const delayMarker = sc.stopHookDelayMarker
      if (delayMs > 0 && delayMarker && !fs.existsSync(delayMarker)) {
        try {
          fs.writeFileSync(delayMarker, String(Date.now()))
        } catch {}
        logEvent('tui/stop_hook_delayed', { conversationId, delayMs })
        setTimeout(fireStop, Math.min(delayMs, 15_000))
      } else {
        fireStop()
      }
      return
    }
    const reply = `Antigravity reply on Account ${acct.tag} (${conversationId}).`
    const modelRow = `${JSON.stringify({
      step_index: stepIndex,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: new Date().toISOString(),
      content: reply
    })}\n`
    stepIndex += 1
    fs.appendFileSync(transcriptPath, modelRow)
    fs.appendFileSync(path.join(transcriptDir, 'transcript.jsonl'), modelRow)
    process.stdout.write(`\r\n${reply}\r\n`)
    invokeOrcaHook('Stop', {
      conversationId,
      model: currentModel,
      transcriptPath,
      fullyIdle: true,
      terminationReason: 'COMPLETED'
    })
    drawComposer('')
  }, 150)
}

function parseEditorCommand(editorSpec, promptFile) {
  const spec = (editorSpec || (isWin ? 'notepad.exe' : 'vim')).trim()
  if (isWin && /^cmd(?:\.exe)?\s+\/c\s+/i.test(spec)) {
    const rest = spec.replace(/^cmd(?:\.exe)?\s+\/c\s+/i, '').trim()
    return { bin: 'cmd.exe', args: ['/c', `${rest} "${promptFile}"`], windowsVerbatimArguments: true }
  }
  if (isWin && /\.cmd"?$/i.test(spec)) {
    const clean = spec.replace(/^"|"$/g, '')
    return { bin: 'cmd.exe', args: ['/c', `"${clean}" "${promptFile}"`], windowsVerbatimArguments: true }
  }
  const clean = spec.replace(/^"|"$/g, '')
  return { bin: clean, args: [promptFile], windowsVerbatimArguments: false }
}

function openExternalEditor() {
  if (editorActive) return
  editorActive = true
  const digits = String(Math.floor(100000000 + Math.random() * 900000000))
  const promptFile = path.join(os.tmpdir(), `antigravity-prompt-${digits}.txt`)
  fs.writeFileSync(promptFile, draft, { mode: 0o600 })
  const editorSpec = process.env.VISUAL || process.env.EDITOR || (isWin ? 'notepad.exe' : 'vim')
  const { bin, args, windowsVerbatimArguments } = parseEditorCommand(editorSpec, promptFile)

  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false)
    } catch {}
  }
  process.stdin.pause()

  logEvent('tui/editor_open', { conversationId, promptFile, editorSpec, bin, args })
  const child = spawn(bin, args, {
    stdio: 'inherit',
    ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
  })
  editorChild = child
  logEvent('tui/editor_spawned', { conversationId, promptFile, editorPid: child.pid })

  child.on('exit', (code, signal) => {
    editorChild = null
    editorActive = false
    let updated = draft
    try {
      if (fs.existsSync(promptFile)) {
        updated = fs.readFileSync(promptFile, 'utf8').replace(/\r?\n$/, '')
        fs.unlinkSync(promptFile)
      }
    } catch {}
    draft = updated
    logEvent('tui/editor_close', { conversationId, promptFile, code, signal, content: draft })
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(true)
      } catch {}
    }
    process.stdin.resume()
    drawComposer(draft)
  })
}

if (process.stdin.isTTY) {
  try {
    process.stdin.setRawMode(true)
  } catch {}
}
drawComposer('')
logEvent('tui/ready', { conversationId })

if (initialPrompt) {
  setTimeout(() => runTurn(initialPrompt), 350)
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (editorActive) return
  const cleaned = chunk.replace(/\x1b\[200~/g, '').replace(/\x1b\[201~/g, '')
  for (const ch of cleaned) {
    if (ch === '\x03') {
      cleanupChildren()
      process.exit(0)
    }
    if (ch === '\x07') {
      openExternalEditor()
      return
    }
    if (ch === '\r' || ch === '\n') {
      const toSend = draft
      draft = ''
      process.stdout.write('\x1b[2B\r\n')
      runTurn(toSend)
      continue
    }
    if (ch === '\x7f' || ch === '\b') {
      if (draft.length > 0) {
        draft = draft.slice(0, -1)
        process.stdout.write('\b \b')
      }
      continue
    }
    if (ch >= ' ') {
      draft += ch
      process.stdout.write(ch)
    }
  }
})
process.stdin.resume()

const onSignal = (sig) => {
  logEvent('tui/signal', { conversationId, signal: sig, editorActive, draft })
  if (editorChild && !editorChild.killed) {
    try {
      editorChild.kill()
    } catch {}
  }
  cleanupChildren()
  process.exit(0)
}
process.on('SIGTERM', () => onSignal('SIGTERM'))
process.on('SIGINT', () => onSignal('SIGINT'))
process.on('SIGHUP', () => onSignal('SIGHUP'))
