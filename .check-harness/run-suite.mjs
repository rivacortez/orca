#!/usr/bin/env node
// Cross-platform whole-app verification suite for terminal prompt-editor account switch holds.
import crypto from 'node:crypto'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

const require = createRequire(import.meta.url)

const WORKTREE = path.resolve(process.env.CHECK_WORKTREE || process.cwd())
const WORK_DIR = path.resolve(process.env.CHECK_WORK_DIR)
const HARNESS_DIR = path.resolve(process.env.CHECK_HARNESS_DIR)
const OUT_DIR = path.resolve(process.env.CHECK_OUT_DIR)
const NPM_TOOLS_DIR = path.resolve(process.env.CHECK_NPM_TOOLS_DIR)
const HEAD_OUT_DIR = path.resolve(process.env.CHECK_HEAD_OUT_DIR)
const BASE_OUT_DIR = path.resolve(process.env.CHECK_BASE_OUT_DIR)
const TERM_HOST_BIN = path.resolve(process.env.CHECK_TERM_HOST_BIN)
const TERM_HOST_SHA = String(process.env.CHECK_TERM_HOST_SHA || '').trim().toLowerCase()
const HEAD_SHA = String(process.env.CHECK_HEAD_SHA || '')
const BASE_SHA = String(process.env.CHECK_BASE_SHA || '')
const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'
const IS_LINUX = process.platform === 'linux'

const { chromium } = require(path.join(WORKTREE, 'node_modules', 'playwright-core'))
const ELECTRON_BIN = IS_WIN
  ? path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron.exe')
  : IS_MAC
    ? path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
    : path.join(WORKTREE, 'node_modules', 'electron', 'dist', 'electron')

fs.mkdirSync(OUT_DIR, { recursive: true })
const RAW_LOGS_DIR = path.join(OUT_DIR, 'raw-logs')
fs.mkdirSync(RAW_LOGS_DIR, { recursive: true })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (msg) => console.log(`[${new Date().toISOString().slice(11, 23)}] ${msg}`)

function sha256File(filePath) {
  const h = crypto.createHash('sha256')
  h.update(fs.readFileSync(filePath))
  return h.digest('hex')
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
  })
}

function findRealBinaries() {
  const claudePkg = path.join(NPM_TOOLS_DIR, 'node_modules', '@anthropic-ai', 'claude-code')
  let realClaude = null
  for (const rel of [path.join('bin', 'claude.exe'), path.join('bin', 'claude'), 'cli.js']) {
    const cand = path.join(claudePkg, rel)
    if (fs.existsSync(cand)) {
      realClaude = fs.realpathSync(cand)
      break
    }
  }
  const codexPkg = path.join(NPM_TOOLS_DIR, 'node_modules', '@openai')
  let realCodex = null
  if (fs.existsSync(codexPkg)) {
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name)
        if (ent.isDirectory()) walk(full)
        else if (ent.isFile() && (ent.name === 'codex' || ent.name === 'codex.exe')) {
          if (full.includes('vendor')) realCodex = fs.realpathSync(full)
        }
      }
    }
    walk(codexPkg)
  }
  if (!realCodex) {
    const fallback = path.join(NPM_TOOLS_DIR, 'node_modules', '.bin', IS_WIN ? 'codex.cmd' : 'codex')
    if (fs.existsSync(fallback)) realCodex = fs.realpathSync(fallback)
  }
  let vimBin = null
  if (IS_WIN) {
    for (const cand of [
      'C:\\Program Files\\Git\\usr\\bin\\vim.exe',
      'C:\\Program Files (x86)\\Git\\usr\\bin\\vim.exe'
    ]) {
      if (fs.existsSync(cand)) {
        vimBin = cand
        break
      }
    }
  } else {
    for (const name of ['vim', 'nvim']) {
      const res = spawnSync('which', [name], { encoding: 'utf8' })
      if (res.status === 0 && res.stdout.trim()) {
        vimBin = res.stdout.trim()
        break
      }
    }
  }
  return { realClaude, realCodex, vimBin }
}

const BINS = findRealBinaries()
log(`Resolved binaries: ${JSON.stringify(BINS)}`)
if (!BINS.realClaude || !BINS.realCodex || !BINS.vimBin) {
  throw new Error(`Missing required binary: ${JSON.stringify(BINS)}`)
}

function getProcessTable() {
  if (IS_WIN) {
    const ps =
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress'
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 20_000
    })
    if (res.status !== 0) return []
    try {
      const parsed = JSON.parse(res.stdout || '[]')
      const arr = Array.isArray(parsed) ? parsed : [parsed]
      return arr
        .filter((r) => r && typeof r.ProcessId === 'number')
        .map((r) => ({
          pid: r.ProcessId,
          ppid: r.ParentProcessId || 0,
          name: String(r.Name || ''),
          execPath: r.ExecutablePath ? String(r.ExecutablePath) : null,
          cmd: String(r.CommandLine || r.Name || '')
        }))
    } catch {
      return []
    }
  }
  const args = IS_MAC ? ['-axo', 'pid=,ppid=,stat=,comm=,args='] : ['-eo', 'pid=,ppid=,stat=,comm=,args=']
  const res = spawnSync('ps', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 15_000 })
  if (res.status !== 0) return []
  const rows = []
  for (const line of (res.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line)
    if (!m) continue
    if (m[3].includes('Z')) continue
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      stat: m[3],
      name: m[4],
      execPath: null,
      cmd: m[5]
    })
  }
  return rows
}

function descendantsOf(rows, rootPid) {
  const byParent = new Map()
  for (const r of rows) {
    if (!byParent.has(r.ppid)) byParent.set(r.ppid, [])
    byParent.get(r.ppid).push(r)
  }
  const out = []
  const q = [rootPid]
  const seen = new Set([rootPid])
  while (q.length > 0) {
    const cur = q.shift()
    for (const child of byParent.get(cur) || []) {
      if (seen.has(child.pid)) continue
      seen.add(child.pid)
      out.push(child)
      q.push(child.pid)
    }
  }
  return out
}

function isPidAlive(rows, pid) {
  return rows.some((r) => r.pid === pid)
}

function resolveExecPath(pid, fallback) {
  if (fallback && fs.existsSync(fallback)) return fallback
  if (IS_LINUX) {
    try {
      return fs.readlinkSync(`/proc/${pid}/exe`)
    } catch {
      return fallback
    }
  }
  if (IS_MAC) {
    const res = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn'], { encoding: 'utf8', timeout: 8000 })
    if (res.status === 0) {
      for (const line of (res.stdout || '').split('\n')) {
        if (line.startsWith('n') && line.includes('orca-terminal-host')) {
          return line.slice(1).trim()
        }
      }
    }
  }
  return fallback
}

function makeFakeCodexJwt(email, sub, provId) {
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const payload = {
    email,
    email_verified: true,
    sub,
    iat: now - 60,
    exp: now + 30 * 86400,
    'https://api.openai.com/auth': {
      chatgpt_account_id: provId,
      chatgpt_plan_type: 'plus',
      chatgpt_user_id: sub,
      user_id: sub
    },
    'https://api.openai.com/profile': { email, email_verified: true }
  }
  return `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u(payload)}.test_sig`
}

function makeFakeAgyTokenJson(tag) {
  const t = tag.toLowerCase()
  const email = `agy-${t}@example.invalid`
  const sub = `sub_agy_${t}`
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const idToken = `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({
    iss: 'https://accounts.google.com',
    sub,
    email,
    email_verified: true,
    iat: now - 60,
    exp: now + 3600
  })}.test_sig`
  return JSON.stringify(
    {
      auth_method: 'consumer',
      id_token: idToken,
      id_token_email: email,
      token: {
        access_token: `ya29.test-acct-${t}`,
        refresh_token: `1//test-refresh-${t}`,
        token_type: 'Bearer',
        expiry: new Date(Date.now() + 3600_000).toISOString()
      }
    },
    null,
    2
  )
}

function writeAgyCredentialToHostStore(homeDir, tag) {
  const json = makeFakeAgyTokenJson(tag)
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli')
  fs.mkdirSync(dir, { recursive: true })
  if (IS_LINUX) {
    spawnSync('secret-tool', ['clear', 'service', 'gemini', 'username', 'antigravity-unified'], {
      stdio: 'ignore',
      timeout: 3000
    })
    const encoded = 'go-keyring-base64:' + Buffer.from(json, 'utf8').toString('base64')
    const res = spawnSync(
      'secret-tool',
      ['store', '--label=Password for antigravity on gemini', 'service', 'gemini', 'username', 'antigravity'],
      { input: encoded, encoding: 'utf8', timeout: 5000 }
    )
    if (res.status !== 0) {
      throw new Error(`secret-tool store failed: ${res.stderr}`)
    }
    return
  }
  const tokenPath = path.join(dir, 'antigravity-oauth-token')
  fs.writeFileSync(tokenPath, json, { mode: 0o600 })
  if (IS_WIN) {
    const user = process.env.USERNAME || 'runneradmin'
    execFileSync(
      'icacls.exe',
      [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)(F)`, '*S-1-5-18:(OI)(CI)(F)', '*S-1-5-32-544:(OI)(CI)(F)'],
      { stdio: 'ignore' }
    )
    execFileSync(
      'icacls.exe',
      [tokenPath, '/inheritance:r', '/grant:r', `${user}:(F)`, '*S-1-5-18:(F)', '*S-1-5-32-544:(F)'],
      { stdio: 'ignore' }
    )
  }
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Synthetic Repo\n')
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: IS_WIN ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, env: gitEnv })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir, env: gitEnv })
}

function swapBuildOut(targetOutDir) {
  const dest = path.join(WORKTREE, 'out')
  if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true })
  fs.cpSync(targetOutDir, dest, { recursive: true })
}

function prepareEnvironment(runName, opts = {}) {
  const runDir = path.join(WORK_DIR, 'runs', runName)
  fs.rmSync(runDir, { recursive: true, force: true })
  const homeDir = path.join(runDir, 'home')
  const userData = path.join(runDir, 'userData')
  const binDir = path.join(runDir, 'bin')
  const wsDir = path.join(runDir, 'workspaces')
  const tmpDir = path.join(runDir, 'tmp')
  const repoMain = path.join(runDir, 'repo-main')
  const repoHidden = path.join(runDir, 'repo-hidden')
  const appData = path.join(homeDir, 'AppData', 'Roaming')
  const localAppData = path.join(homeDir, 'AppData', 'Local')
  const mockPort = opts.mockPort

  for (const d of [
    homeDir,
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.claude'),
    path.join(homeDir, '.gemini', 'antigravity-cli'),
    path.join(homeDir, '.config'),
    path.join(homeDir, '.local', 'share'),
    path.join(homeDir, '.local', 'state'),
    path.join(homeDir, '.cache'),
    appData,
    localAppData,
    userData,
    binDir,
    wsDir,
    tmpDir
  ]) {
    fs.mkdirSync(d, { recursive: true })
  }

  initGitRepo(repoMain)
  initGitRepo(repoHidden)

  const bgScript = path.join(HARNESS_DIR, 'bg-viewer.mjs')
  const posixRc = `export PS1="$ "\nif [ -n "\${TEST_BG_VIEWER_FILE:-}" ] && [ -z "\${__TEST_BG_STARTED:-}" ]; then export __TEST_BG_STARTED=1; "${process.execPath}" "${bgScript}" "$TEST_BG_VIEWER_FILE" >/dev/null 2>&1 & fi\n`
  fs.writeFileSync(path.join(homeDir, '.bashrc'), posixRc)
  fs.writeFileSync(path.join(homeDir, '.bash_profile'), posixRc)
  fs.writeFileSync(path.join(homeDir, '.profile'), posixRc)
  fs.writeFileSync(path.join(homeDir, '.zshrc'), posixRc)
  fs.writeFileSync(path.join(homeDir, '.zprofile'), posixRc)
  fs.writeFileSync(path.join(homeDir, '.vimrc'), 'set shortmess+=I noswapfile nobackup\n')
  fs.writeFileSync(path.join(homeDir, '_vimrc'), 'set shortmess+=I noswapfile nobackup\n')
  if (IS_WIN) {
    const psLine = `if ($env:TEST_BG_VIEWER_FILE -and -not $env:__TEST_BG_STARTED) { $env:__TEST_BG_STARTED = '1'; Start-Process -NoNewWindow -FilePath '${process.execPath.replace(/'/g, "''")}' -ArgumentList @('${bgScript.replace(/'/g, "''")}', $env:TEST_BG_VIEWER_FILE) }\r\n`
    for (const sub of ['Documents\\WindowsPowerShell', 'Documents\\PowerShell']) {
      const pdir = path.join(homeDir, sub)
      fs.mkdirSync(pdir, { recursive: true })
      fs.writeFileSync(path.join(pdir, 'Microsoft.PowerShell_profile.ps1'), psLine)
    }
  }

  // Stand-in agy & real claude/codex in binDir.
  fs.writeFileSync(path.join(binDir, 'package.json'), JSON.stringify({ type: 'module' }))
  const agyScriptDest = path.join(binDir, 'agy')
  const agySrc = fs.readFileSync(path.join(HARNESS_DIR, 'standin-agy.mjs'), 'utf8').replace(/^#!.*\n/, '')

  if (IS_WIN) {
    fs.writeFileSync(agyScriptDest, agySrc)
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(HARNESS_DIR, 'win-wrappers.ps1'),
        '-BinDir',
        binDir,
        '-NodeExe',
        process.execPath,
        '-StandinAgyScript',
        agyScriptDest,
        '-RealClaudeExe',
        BINS.realClaude,
        '-MockPort',
        String(mockPort),
        '-VimExe',
        BINS.vimBin
      ],
      { stdio: 'inherit' }
    )
  } else {
    fs.writeFileSync(agyScriptDest, `#!${process.execPath}\n${agySrc}`, { mode: 0o755 })
    const claudeWrapper = path.join(binDir, 'claude')
    if (opts.nativeClaudeLayout) {
      // Native install layout: executable launched as ~/.local/share/claude/versions/<version> without argv[0]=claude.
      const verDir = path.join(homeDir, '.local', 'share', 'claude', 'versions')
      fs.mkdirSync(verDir, { recursive: true })
      const verBin = path.join(verDir, '2.1.358')
      fs.copyFileSync(BINS.realClaude, verBin)
      fs.chmodSync(verBin, 0o755)
      fs.writeFileSync(
        claudeWrapper,
        `#!/usr/bin/env bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:${mockPort}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export DISABLE_AUTOUPDATER=1
if [ -n "\${CLAUDE_CONFIG_DIR:-}" ] && [ -f "$CLAUDE_CONFIG_DIR/.credentials.json" ]; then
  export CLAUDE_CODE_OAUTH_TOKEN=$("${process.execPath}" -e "try{console.log(JSON.parse(require('fs').readFileSync(process.env.CLAUDE_CONFIG_DIR+'/.credentials.json','utf8')).claudeAiOauth.accessToken||'')}catch{}")
fi
exec "${verBin}" "$@"
`,
        { mode: 0o755 }
      )
    } else {
      fs.writeFileSync(
        claudeWrapper,
        `#!/usr/bin/env bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:${mockPort}"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
export DISABLE_AUTOUPDATER=1
if [ -n "\${CLAUDE_CONFIG_DIR:-}" ] && [ -f "$CLAUDE_CONFIG_DIR/.credentials.json" ]; then
  export CLAUDE_CODE_OAUTH_TOKEN=$("${process.execPath}" -e "try{console.log(JSON.parse(require('fs').readFileSync(process.env.CLAUDE_CONFIG_DIR+'/.credentials.json','utf8')).claudeAiOauth.accessToken||'')}catch{}")
fi
exec -a claude "${BINS.realClaude}" "$@"
`,
        { mode: 0o755 }
      )
    }
    fs.symlinkSync(BINS.realCodex, path.join(binDir, 'codex'))
  }

  const mcpScript = path.join(HARNESS_DIR, 'mcp-server.mjs')
  const mcpToml = opts.enableMcp
    ? `\n[mcp_servers.local_test]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(mcpScript)}]\n`
    : ''
  const codexConfigToml = `model = "gpt-5.4"
model_provider = "mock"
chatgpt_base_url = "http://127.0.0.1:${mockPort}/backend-api"
approval_policy = "never"
sandbox_mode = "danger-full-access"
check_for_update_on_startup = false

[features]
apps = false

[model_providers.mock]
name = "Mock"
base_url = "http://127.0.0.1:${mockPort}/v1"
env_key = "MOCK_OPENAI_KEY"
wire_api = "responses"
supports_websockets = false
env_http_headers = { "x-test-codex-home" = "CODEX_HOME" }

[projects.${JSON.stringify(repoMain)}]
trust_level = "trusted"

[projects.${JSON.stringify(repoHidden)}]
trust_level = "trusted"
${mcpToml}`

  const codexConfigNoBaseToml = codexConfigToml.replace(/^chatgpt_base_url = .*\n/m, '')
  fs.writeFileSync(
    path.join(homeDir, '.codex', 'config.toml'),
    opts.codexUsageProxy ? codexConfigNoBaseToml : codexConfigToml
  )
  const sysJwt = makeFakeCodexJwt('system@example.invalid', 'user_system', 'acct_system')
  fs.writeFileSync(
    path.join(homeDir, '.codex', 'auth.json'),
    JSON.stringify(
      {
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens: { id_token: sysJwt, access_token: sysJwt, refresh_token: 'ref-sys', account_id: 'acct_system' },
        last_refresh: new Date().toISOString()
      },
      null,
      2
    ),
    { mode: 0o600 }
  )

  const nowMs = Date.now()
  const codexDefs = [
    { id: 'test-codex-a', email: 'alpha@example.invalid', provId: 'acct_a', label: 'alpha@example.invalid' },
    { id: 'test-codex-b', email: 'beta@example.invalid', provId: 'acct_b', label: 'beta@example.invalid' },
    { id: 'test-codex-c', email: 'gamma@example.invalid', provId: 'acct_c', label: 'gamma@example.invalid' }
  ]
  const codexManagedAccounts = codexDefs.map(({ id, email, provId, label }, i) => {
    const managedHomePath = path.join(userData, 'codex-accounts', id, 'home')
    fs.mkdirSync(managedHomePath, { recursive: true })
    fs.writeFileSync(path.join(managedHomePath, '.orca-managed-home'), `${id}\n`)
    const jwt = makeFakeCodexJwt(email, `user_${id}`, provId)
    fs.writeFileSync(
      path.join(managedHomePath, 'auth.json'),
      JSON.stringify(
        {
          auth_mode: 'chatgpt',
          OPENAI_API_KEY: null,
          tokens: { id_token: jwt, access_token: jwt, refresh_token: `ref-${id}`, account_id: provId },
          last_refresh: new Date().toISOString()
        },
        null,
        2
      ),
      { mode: 0o600 }
    )
    fs.writeFileSync(
      path.join(managedHomePath, 'config.toml'),
      opts.codexUsageProxy && id !== 'test-codex-a' ? codexConfigNoBaseToml : codexConfigToml
    )
    return {
      id,
      email,
      displayName: label,
      managedHomePath,
      managedHomeRuntime: 'host',
      providerAccountId: provId,
      workspaceAccountId: provId,
      workspaceLabel: 'Plus',
      chatgptUser: { id: `user_${id}` },
      createdAt: nowMs - 120_000 + i,
      updatedAt: nowMs - 120_000 + i,
      lastAuthenticatedAt: nowMs - 120_000 + i
    }
  })

  const claudeMcpObj = opts.enableMcp
    ? { local_test: { type: 'stdio', command: process.execPath, args: [mcpScript] } }
    : {}
  const claudeBaseSettings = { skipDangerousModePermissionPrompt: true }
  fs.writeFileSync(path.join(homeDir, '.claude', 'settings.json'), JSON.stringify(claudeBaseSettings, null, 2))
  fs.writeFileSync(
    path.join(homeDir, '.claude.json'),
    JSON.stringify(
      {
        hasCompletedOnboarding: true,
        bypassPermissionsModeAccepted: true,
        mcpServers: claudeMcpObj,
        projects: {
          [repoMain]: { allowedTools: [], hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, mcpServers: claudeMcpObj },
          [repoHidden]: { allowedTools: [], hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, mcpServers: claudeMcpObj }
        }
      },
      null,
      2
    )
  )

  const claudeDefs = [
    { tag: 'a', id: 'test-claude-a', email: 'claude-a@example.invalid', label: 'claude-a@example.invalid' },
    { tag: 'b', id: 'test-claude-b', email: 'claude-b@example.invalid', label: 'claude-b@example.invalid' },
    { tag: 'c', id: 'test-claude-c', email: 'claude-c@example.invalid', label: 'claude-c@example.invalid' }
  ]
  const claudeManagedAccounts = claudeDefs.map(({ tag, id, email, label }, i) => {
    const profileHome = path.join(userData, 'claude-profiles', id, 'home')
    fs.mkdirSync(profileHome, { recursive: true, mode: 0o700 })
    const hexTag = Buffer.from(`t-${tag}`).toString('hex').padStart(12, '0').slice(-12)
    const accountUuid = `00000000-0000-4000-8000-${hexTag}`
    const orgUuid = `00000000-0000-4000-9000-${hexTag}`
    fs.writeFileSync(
      path.join(profileHome, '.credentials.json'),
      JSON.stringify(
        {
          claudeAiOauth: {
            accessToken: `sk-ant-oat01-test-oauth-${tag}`,
            refreshToken: `sk-ant-ort01-test-refresh-${tag}`,
            expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
            scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'],
            subscriptionType: 'max',
            rateLimitTier: 'default_claude_max_20x'
          }
        },
        null,
        2
      ),
      { mode: 0o600 }
    )
    fs.writeFileSync(
      path.join(profileHome, '.claude.json'),
      JSON.stringify(
        {
          oauthAccount: {
            accountUuid,
            emailAddress: email,
            organizationUuid: orgUuid,
            organizationName: `Org ${tag.toUpperCase()}`,
            organizationRole: 'admin',
            billingType: 'stripe_subscription',
            displayName: label
          },
          hasCompletedOnboarding: true,
          bypassPermissionsModeAccepted: true,
          mcpServers: claudeMcpObj,
          projects: {
            [repoMain]: { allowedTools: [], hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, mcpServers: claudeMcpObj },
            [repoHidden]: { allowedTools: [], hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, mcpServers: claudeMcpObj }
          }
        },
        null,
        2
      )
    )
    const profileSettings =
      opts.claudeUsageProxy && tag !== 'a'
        ? {
            ...claudeBaseSettings,
            env: {
              HTTPS_PROXY: `http://127.0.0.1:${mockPort}`,
              NO_PROXY: '127.0.0.1,localhost'
            }
          }
        : claudeBaseSettings
    fs.writeFileSync(path.join(profileHome, 'settings.json'), JSON.stringify(profileSettings, null, 2))
    return {
      id,
      email,
      displayName: label,
      managedAuthPath: '',
      managedAuthRuntime: 'host',
      authMethod: 'subscription-oauth',
      organizationUuid: orgUuid,
      organizationName: `Org ${tag.toUpperCase()}`,
      createdAt: nowMs - 120_000 + i,
      updatedAt: nowMs - 120_000 + i,
      lastAuthenticatedAt: nowMs - 120_000 + i
    }
  })

  fs.writeFileSync(
    path.join(homeDir, '.gemini', 'antigravity-cli', 'trustedFolders.json'),
    JSON.stringify({ [repoMain]: 'TRUST_FOLDER', [repoHidden]: 'TRUST_FOLDER' }, null, 2)
  )

  const agyLogPath = path.join(runDir, 'agy-events.jsonl')
  const agyScenarioPath = path.join(runDir, 'agy-scenario.json')
  fs.writeFileSync(
    agyScenarioPath,
    JSON.stringify({ limitedAccounts: [], mcpScript: opts.enableMcp ? mcpScript : null }, null, 2)
  )

  let tlsKeyPath = null
  let tlsCertPath = null
  if (opts.claudeUsageProxy || opts.codexUsageProxy) {
    tlsKeyPath = path.join(tmpDir, 'usage-proxy.key')
    tlsCertPath = path.join(tmpDir, 'usage-proxy.crt')
    const opensslBin = IS_WIN && fs.existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe')
      ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
      : 'openssl'
    execFileSync(
      opensslBin,
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '2',
        '-keyout',
        tlsKeyPath,
        '-out',
        tlsCertPath,
        '-subj',
        '/CN=usage-proxy',
        '-addext',
        'subjectAltName=DNS:api.anthropic.com,DNS:chatgpt.com'
      ],
      { stdio: 'ignore' }
    )
  }

  const fallbackCooldownUntil = nowMs - 60_000 + 5 * 60 * 60 * 1000
  const seededCooldowns = {}
  if (opts.seedFallbackCooldowns === 'claude') {
    seededCooldowns.claude = {
      'v1:s:all': fallbackCooldownUntil,
      'v1:m:test-claude-b:all': fallbackCooldownUntil,
      'v1:m:test-claude-c:all': fallbackCooldownUntil
    }
  } else if (opts.seedFallbackCooldowns === 'codex') {
    seededCooldowns.codex = {
      'v1:s:all': fallbackCooldownUntil,
      'v1:m:test-codex-b:all': fallbackCooldownUntil,
      'v1:m:test-codex-c:all': fallbackCooldownUntil
    }
  }

  const settings = {
    workspaceDir: wsDir,
    agentStatusHooksEnabled: true,
    agentHookAdmission: {
      version: 3,
      phase: 'settled',
      selectedHookIds: ['claude', 'codex', 'antigravity']
    },
    claudeOAuthUsageEnabled: opts.claudeUsageProxy === true,
    codexShareHistoryAcrossAccounts: opts.codexShareHistory !== false,
    claudeAccountSwitchRunningSessions: opts.claudePolicy || 'restart',
    antigravityAccountSwitchRunningSessions: opts.agyPolicy || 'restart',
    automaticAccountSwitching: opts.autoSwitch === true,
    automaticUpdateMode: 'off',
    automaticUpdates: false,
    checkAgentCliUpdates: false,
    nativeChatAutoContinueAfterUsageLimit: true,
    nativeChatAutoContinueAfterUsageLimitDefaultedOn: true,
    nativeChatInheritShellEnvironment: false,
    nativeChatProviders: { claude: false, codex: false, antigravity: false },
    statusBarUsageMode: 'verbose',
    usagePercentageDisplay: 'used',
    telemetry: {
      optedIn: false,
      installId: '00000000-0000-4000-8000-000000000000',
      existedBeforeTelemetryRelease: false
    },
    automaticAccountSwitchFloors: {
      codex: nowMs - 60_000,
      claude: nowMs - 60_000,
      antigravity: nowMs - 60_000
    },
    ...(Object.keys(seededCooldowns).length > 0
      ? { accountCooldowns: seededCooldowns, accountFallbackCooldowns: seededCooldowns }
      : {}),
    ...(opts.codexUsageProxy
      ? {
          httpProxyUrl: `http://127.0.0.1:${mockPort}`,
          httpProxyBypassRules: '127.0.0.1,localhost'
        }
      : {}),
    codexManagedAccounts,
    activeCodexManagedAccountId: codexManagedAccounts[0].id,
    activeCodexManagedAccountIdsByRuntime: { host: codexManagedAccounts[0].id, wsl: {} },
    claudeManagedAccounts,
    activeClaudeManagedAccountId: claudeManagedAccounts[0].id,
    activeClaudeManagedAccountIdsByRuntime: { host: claudeManagedAccounts[0].id, wsl: {} },
    providerAccountOrder: {
      codex: codexManagedAccounts.map((a) => a.id),
      claude: claudeManagedAccounts.map((a) => a.id)
    }
  }

  const orcaData = {
    settings,
    onboarding: { flowVersion: 4, closedAt: 1, outcome: 'completed', lastCompletedStep: 5 },
    ui: {
      contextualToursAutoEligible: false,
      usagePercentageDisplayChangeNoticeDismissed: true,
      statusBarUsageMode: 'verbose',
      usagePercentageDisplay: 'used',
      statusBarUsageCompactNoticeDismissed: true
    }
  }
  fs.writeFileSync(path.join(userData, 'orca-data.json'), JSON.stringify(orcaData, null, 2))
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(settings, null, 2))

  return {
    runName,
    runDir,
    homeDir,
    userData,
    binDir,
    wsDir,
    tmpDir,
    repoMain,
    repoHidden,
    appData,
    localAppData,
    agyLogPath,
    agyScenarioPath,
    tlsKeyPath,
    tlsCertPath,
    codexUsageProxy: Boolean(opts.codexUsageProxy),
    flagPath: path.join(runDir, 'limit-flag.json'),
    serverLogPath: path.join(runDir, 'server.jsonl'),
    appLogPath: path.join(runDir, 'app.log')
  }
}

async function waitForCdp(port, timeoutMs = 60_000) {
  const dead = Date.now() + timeoutMs
  while (Date.now() < dead) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })
      if (r.ok) return await r.json()
    } catch {}
    await sleep(250)
  }
  throw new Error(`CDP port ${port} did not become ready`)
}

function saveRawLogs(ctx) {
  for (const [src, suffix] of [
    [ctx.serverLogPath, 'server.jsonl'],
    [ctx.agyLogPath, 'agy-events.jsonl'],
    [ctx.appLogPath, 'app.log']
  ]) {
    if (fs.existsSync(src)) {
      try {
        fs.copyFileSync(src, path.join(RAW_LOGS_DIR, `${ctx.runName}-${suffix}`))
      } catch {}
    }
  }
}

async function launchApp(ctx, opts = {}) {
  const cdpPort = await freePort()
  const mockPort = ctx.mockPort
  fs.writeFileSync(ctx.flagPath, JSON.stringify({ claude: [], codex: [] }))
  const mockArgs = [path.join(HARNESS_DIR, 'mock-server.mjs'), String(mockPort), ctx.flagPath, ctx.serverLogPath]
  if (ctx.tlsKeyPath && ctx.tlsCertPath) {
    mockArgs.push(ctx.tlsKeyPath, ctx.tlsCertPath)
  }
  const mockProc = spawn(process.execPath, mockArgs, { stdio: ['ignore', 'ignore', 'pipe'] })
  await sleep(300)

  const editorVal = opts.editor || BINS.vimBin
  const env = {
    ...process.env,
    HOME: ctx.homeDir,
    USERPROFILE: ctx.homeDir,
    APPDATA: ctx.appData,
    LOCALAPPDATA: ctx.localAppData,
    XDG_CONFIG_HOME: path.join(ctx.homeDir, '.config'),
    XDG_DATA_HOME: path.join(ctx.homeDir, '.local', 'share'),
    XDG_STATE_HOME: path.join(ctx.homeDir, '.local', 'state'),
    XDG_CACHE_HOME: path.join(ctx.homeDir, '.cache'),
    CLAUDE_CONFIG_DIR: path.join(ctx.homeDir, '.claude'),
    CODEX_HOME: path.join(ctx.homeDir, '.codex'),
    TMPDIR: ctx.tmpDir,
    TEMP: ctx.tmpDir,
    TMP: ctx.tmpDir,
    EDITOR: editorVal,
    VISUAL: editorVal,
    MOCK_OPENAI_KEY: 'test-mock-openai-key',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DO_NOT_TRACK: '1',
    ORCA_BACKGROUND_LAUNCH: '1',
    ORCA_DISABLE_MACOS_LOGIN_SHELL: '1',
    ORCA_E2E_USER_DATA_DIR: ctx.userData,
    ORCA_E2E_HOME_DIR: ctx.homeDir,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    TEST_AGY_LOG: ctx.agyLogPath,
    TEST_AGY_SCENARIO: ctx.agyScenarioPath,
    PATH: `${ctx.binDir}${path.delimiter}${IS_WIN ? `${path.dirname(BINS.realCodex)}${path.delimiter}` : ''}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}`
  }
  if (!IS_LINUX) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
  }
  if (opts.bgViewerFile) {
    env.TEST_BG_VIEWER_FILE = opts.bgViewerFile
    if (!IS_WIN) env.BASH_ENV = path.join(ctx.homeDir, '.bashrc')
  } else {
    delete env.TEST_BG_VIEWER_FILE
    delete env.BASH_ENV
  }
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'ZDOTDIR']) {
    delete env[k]
  }
  if (IS_LINUX) {
    env.XDG_SESSION_TYPE = 'x11'
    env.GDK_BACKEND = 'x11'
    env.ELECTRON_OZONE_PLATFORM_HINT = 'x11'
    env.OZONE_PLATFORM = 'x11'
    delete env.WAYLAND_DISPLAY
  }

  const electronArgs = [
    WORKTREE,
    `--user-data-dir=${ctx.userData}`,
    `--remote-debugging-port=${cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
    '--disable-background-networking',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    '--no-sandbox',
    '--disable-gpu'
  ]
  if (IS_LINUX) {
    electronArgs.push('--ozone-platform=x11', '--password-store=gnome-libsecret')
  } else {
    electronArgs.push('--use-mock-keychain')
  }
  if (ctx.tlsCertPath) {
    electronArgs.push('--ignore-certificate-errors')
  }
  if (ctx.codexUsageProxy) {
    electronArgs.push(
      `--proxy-server=http://127.0.0.1:${mockPort}`,
      '--proxy-bypass-list=127.0.0.1;localhost'
    )
  }

  const appLogFd = fs.openSync(ctx.appLogPath, 'a')
  const appProc = spawn(ELECTRON_BIN, electronArgs, {
    env,
    stdio: ['ignore', appLogFd, appLogFd]
  })
  let browser = null

  const stop = async () => {
    try {
      if (browser) await browser.close()
    } catch {}
    try {
      if (appProc.pid && !appProc.killed) {
        if (IS_WIN) {
          spawnSync('taskkill', ['/PID', String(appProc.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
          process.kill(appProc.pid, 'SIGTERM')
          await sleep(1000)
          try {
            process.kill(appProc.pid, 'SIGKILL')
          } catch {}
        }
      }
    } catch {}
    const procs = getProcessTable()
    for (const r of procs) {
      if (r.cmd.includes(ctx.userData) && r.pid !== process.pid) {
        try {
          if (IS_WIN) spawnSync('taskkill', ['/PID', String(r.pid), '/T', '/F'], { stdio: 'ignore' })
          else process.kill(r.pid, 'SIGKILL')
        } catch {}
      }
    }
    try {
      if (mockProc.pid && !mockProc.killed) {
        if (IS_WIN) spawnSync('taskkill', ['/PID', String(mockProc.pid), '/T', '/F'], { stdio: 'ignore' })
        else mockProc.kill()
      }
    } catch {}
    try {
      fs.closeSync(appLogFd)
    } catch {}
    saveRawLogs(ctx)
  }

  try {
    await waitForCdp(cdpPort, 60_000)
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 30_000 })
    let page = null
    const dead = Date.now() + 45_000
    while (Date.now() < dead && !page) {
      for (const bc of browser.contexts()) {
        for (const p of bc.pages()) {
          try {
            if (await p.evaluate(() => Boolean(window.api?.runtime?.call && window.api?.pty && window.api?.repos))) {
              page = p
              break
            }
          } catch {}
        }
        if (page) break
      }
      if (!page) await sleep(250)
    }
    if (!page) throw new Error('Renderer page did not become ready')
    await page.setViewportSize({ width: 1280, height: 800 })
    await sleep(1500)
    await dismissPopups(page)
    await installToastRecorder(page)

    const hookDir = path.join(ctx.homeDir, '.orca', 'agent-hooks')
    const hookDead = Date.now() + 12_000
    while (Date.now() < hookDead) {
      if (fs.existsSync(hookDir) && fs.readdirSync(hookDir).length >= 2) break
      await sleep(300)
    }

    await page.evaluate(
      async ({ mainP, hiddenP }) => {
        const list = await window.api.repos.list()
        if (!list.some((r) => r.path === mainP)) await window.api.repos.add({ path: mainP, kind: 'git' })
        if (!list.some((r) => r.path === hiddenP)) await window.api.repos.add({ path: hiddenP, kind: 'git' })
      },
      { mainP: ctx.repoMain, hiddenP: ctx.repoHidden }
    )
    await sleep(800)
    await dismissPopups(page)

    const agyIds = {}
    if (opts.seedAgy) {
      for (const d of [
        { tag: 'A', sub: 'sub_agy_a', name: 'agy-a@example.invalid' },
        { tag: 'B', sub: 'sub_agy_b', name: 'agy-b@example.invalid' },
        { tag: 'C', sub: 'sub_agy_c', name: 'agy-c@example.invalid' }
      ]) {
        writeAgyCredentialToHostStore(ctx.homeDir, d.tag)
        const added = await rpc(page, 'accounts.antigravityAddCurrent', { runtime: 'host' })
        const found = (added.accounts || []).find((a) => a.subject === d.sub)
        if (!found) throw new Error(`Failed to add Antigravity ${d.name}: ${JSON.stringify(added)}`)
        agyIds[d.tag] = found.id
        await rpc(page, 'accounts.antigravityRename', {
          target: { runtime: 'host' },
          accountId: found.id,
          displayName: d.name
        })
      }
      await rpc(page, 'accounts.antigravityReorder', {
        target: { runtime: 'host' },
        accountIds: [agyIds.A, agyIds.B, agyIds.C]
      })
      await rpc(page, 'accounts.antigravitySelect', {
        target: { runtime: 'host' },
        accountId: agyIds.A
      })
      await sleep(600)
    }

    return { browser, page, appProc, mockProc, agyIds, stop }
  } catch (err) {
    await stop()
    throw err
  }
}

async function rpc(page, method, params = {}) {
  const resp = await page.evaluate((a) => window.api.runtime.call(a), { method, params })
  if (!resp || resp.ok === false) throw new Error(`RPC ${method} failed: ${JSON.stringify(resp)}`)
  return resp.result ?? resp.data ?? resp
}

async function dismissPopups(page) {
  for (let round = 0; round < 4; round++) {
    const n = await page
      .evaluate(() => {
        let count = 0
        for (const b of document.querySelectorAll('button')) {
          const t = (b.textContent || '').trim()
          const r = b.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) continue
          if (/^(Keep Minimal|Stay in terminal|Got it|Dismiss|Skip|Not now|Later|No thanks)$/i.test(t)) {
            b.click()
            count++
          }
        }
        return count
      })
      .catch(() => 0)
    if (n === 0) break
    await sleep(150)
  }
}

async function installToastRecorder(page) {
  await page.evaluate(() => {
    if (window.__qaToastObserver) {
      try {
        window.__qaToastObserver.disconnect()
      } catch {}
    }
    window.__qaToastSeen = new WeakSet()
    window.__qaToasts = []
    const record = () => {
      for (const el of document.querySelectorAll('[data-sonner-toast]')) {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
        if (!text) continue
        if (!window.__qaToastSeen.has(el)) {
          window.__qaToastSeen.add(el)
          window.__qaToasts.push({ at: Date.now(), text })
        }
      }
    }
    record()
    const obs = new MutationObserver(record)
    obs.observe(document.body, { childList: true, subtree: true, characterData: true })
    window.__qaToastObserver = obs
  })
}

async function clearToasts(page) {
  await page
    .evaluate(() => {
      for (const b of document.querySelectorAll(
        '[data-sonner-toast] button[aria-label*="Close" i], [data-sonner-toast] [data-close-button]'
      )) {
        b.click()
      }
    })
    .catch(() => {})
  await sleep(200)
  await installToastRecorder(page)
}

async function getToasts(page) {
  return await page.evaluate(() => (window.__qaToasts || []).map((t) => t.text))
}

function heldMessages(toasts) {
  return toasts.filter((t) => /wasn.?t moved to the new account|may have unsent text/i.test(t))
}

async function getPtys(page) {
  return await page.evaluate(() => window.api.pty.listSessions())
}

async function getScreenText(page, ptyId) {
  return await page.evaluate(async (id) => {
    try {
      const s = await window.api.pty.getMainBufferSnapshot(id)
      const raw =
        typeof s === 'string'
          ? s
          : [s?.data, s?.frameRestoreAnsi, s?.scrollbackAnsi, s?.snapshotAnsi, s?.text]
              .filter((v) => typeof v === 'string' && v.length > 0)
              .join('\n')
      return raw
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b[@-Z\\-_]/g, '')
    } catch {
      return ''
    }
  }, ptyId)
}

async function writePty(page, ptyId, data) {
  await page.evaluate(({ id, d }) => window.api.pty.write(id, d, 'driving'), { id: ptyId, d: data })
}

function readJsonl(p) {
  if (!fs.existsSync(p)) return []
  return fs
    .readFileSync(p, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return { raw: l }
      }
    })
}

async function waitForTurn(ctx, agent, fromIdx, marker, timeoutMs = 45_000) {
  const dead = Date.now() + timeoutMs
  while (Date.now() < dead) {
    if (agent === 'antigravity') {
      const evs = readJsonl(ctx.agyLogPath).slice(fromIdx)
      const hit = evs.find(
        (e) => e.event === 'tui/prompt' && (!marker || String(e.text || '').includes(marker))
      )
      if (hit) return hit
    } else {
      const evs = readJsonl(ctx.serverLogPath).slice(fromIdx)
      const hit = evs.find(
        (e) =>
          e.provider === agent &&
          e.method === 'POST' &&
          (!marker || String(e.lastUser || '').includes(marker))
      )
      if (hit) return hit
    }
    await sleep(200)
  }
  throw new Error(`Timeout waiting for ${agent} turn marker=${marker}`)
}

async function waitForScreen(page, ptyId, regex, timeoutMs = 15_000) {
  const dead = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < dead) {
    last = await getScreenText(page, ptyId)
    if (regex.test(last)) return { matched: true, text: last }
    await sleep(200)
  }
  return { matched: false, text: last }
}

function findAgentAndEditorPids(rootPid, agent) {
  const rows = getProcessTable()
  const desc = descendantsOf(rows, rootPid)
  const agentRe =
    agent === 'claude'
      ? /(?:(?:^|[\\/])claude(?:\.exe)?(?:\s|$)|\.local\/share\/claude\/versions\/\d+\.\d+\.\d+)/i
      : agent === 'codex'
        ? /(?:^|[\\/])codex(?:\.exe)?(?:\s|$)/i
        : /(?:^|[\\/])agy(?:\.exe)?(?:\s|$)/i
  const promptRe =
    /(?:claude-prompt-[\da-f-]{36}\.md|editor[\\/]\.tmp\w{6}\.md|antigravity-prompt-\d+\.txt)/i
  const agents = desc.filter((r) => agentRe.test(r.cmd) && !r.cmd.includes('app-server'))
  const agentRow = agents[0] || null
  const agentPid = agentRow?.pid || null
  const belowAgent = agentPid ? descendantsOf(rows, agentPid) : []
  const editors = belowAgent.filter((r) => promptRe.test(r.cmd))
  const editorRow = editors[0] || null
  let promptFile = null
  if (editorRow) {
    const m = /([^\s"']*(?:claude-prompt-[\da-f-]{36}\.md|editor[\\/]\.tmp\w{6}\.md|antigravity-prompt-\d+\.txt))/i.exec(
      editorRow.cmd
    )
    if (m) promptFile = m[1]
  }
  const mcpRow = belowAgent.find((r) => r.cmd.includes('mcp-server.mjs')) || null
  const belowAgentPids = new Set(belowAgent.map((r) => r.pid))
  const bgViewerRow =
    desc.find((r) => r.cmd.includes('bg-viewer.mjs') && !belowAgentPids.has(r.pid)) || null
  return { rows, desc, agentPid, agentRow, agents, editorRow, editors, promptFile, mcpRow, bgViewerRow }
}

async function getRootPidForPty(page, ptyId) {
  const list = await getPtys(page)
  const found = list.find((p) => p.id === ptyId)
  return found?.pid ?? found?.rootProcessId ?? null
}

function inspectOrcaRecords(ctx) {
  const snap = {}
  for (const name of ['terminal-pane-accounts', 'codex-pane-accounts']) {
    const p = path.join(ctx.userData, `${name}.json`)
    if (fs.existsSync(p)) {
      try {
        snap[name] = JSON.parse(fs.readFileSync(p, 'utf8'))
      } catch {}
    }
  }
  const hookDb = path.join(ctx.userData, 'agent-hooks', 'last-status.db')
  if (fs.existsSync(hookDb)) {
    try {
      const db = new DatabaseSync(hookDb, { readOnly: true })
      try {
        snap.hookRows = db
          .prepare('select key, value from rows')
          .all()
          .map((r) => {
            try {
              const v = JSON.parse(r.value)
              return {
                key: r.key,
                agentType: v?.payload?.agentType ?? null,
                sessionId: v?.providerSession?.id ?? null
              }
            } catch {
              return { key: r.key }
            }
          })
      } finally {
        db.close()
      }
    } catch {}
  }
  return snap
}

async function getConversationId(ctx, agent, paneKey) {
  const recs = inspectOrcaRecords(ctx)
  const row = (recs.hookRows || []).find((r) => (paneKey && r.key.includes(paneKey)) || r.agentType === agent)
  if (row?.sessionId) return row.sessionId
  if (agent === 'antigravity') {
    const evs = readJsonl(ctx.agyLogPath).filter((e) => e.event === 'tui/start')
    const hit = evs.findLast((e) => !paneKey || e.paneKey === paneKey) || evs[evs.length - 1]
    if (hit?.conversationId) return hit.conversationId
  }
  return null
}

async function launchAgentPane(ctx, page, agent, worktreePath, marker, opts = {}) {
  const fromIdx = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
  let ptyId = null
  let paneKey = null

  if (opts.unshown) {
    const cmd = agent === 'antigravity' ? 'agy' : agent
    const created = await rpc(page, 'terminal.create', {
      worktree: `path:${worktreePath}`,
      command: cmd,
      launchAgent: agent,
      presentation: 'background'
    })
    ptyId = created?.ptyId ?? created?.id ?? created?.terminal?.ptyId
    paneKey = created?.paneKey ?? created?.terminal?.paneKey ?? null
    if (!ptyId) {
      const list = await getPtys(page)
      const last = list[list.length - 1]
      ptyId = last?.id
      paneKey = last?.paneKey ?? null
    }
    await sleep(agent === 'antigravity' ? 1500 : 4500)
    await writePty(page, ptyId, `Hello [M=${marker}]`)
    await sleep(300)
    await writePty(page, ptyId, '\r')
  } else {
    const launch = await rpc(page, 'agent.launch', {
      agent,
      surface: 'terminal',
      target: { kind: 'existing', worktree: `path:${worktreePath}` },
      prompt: { text: `Hello [M=${marker}]`, delivery: 'submit' },
      presentation: 'focused'
    })
    paneKey = launch?.outcome?.paneKey ?? launch?.paneKey
    const dead = Date.now() + 25_000
    while (Date.now() < dead) {
      const pty = (await getPtys(page)).find((p) => p.paneKey === paneKey)
      if (pty) {
        ptyId = pty.id
        break
      }
      await sleep(200)
    }
  }
  if (!ptyId) throw new Error(`PTY not found for ${agent}`)
  const turn1 = await waitForTurn(ctx, agent, fromIdx, marker, 50_000)
  await sleep(1800)
  const rootPid = await getRootPidForPty(page, ptyId)
  const tree = findAgentAndEditorPids(rootPid, agent)
  const convId = await getConversationId(ctx, agent, paneKey)
  return {
    ptyId,
    paneKey,
    rootPid,
    agentPid: tree.agentPid,
    agentCmd: tree.agentRow?.cmd || null,
    convId,
    turn1
  }
}

async function openPromptEditorAndTypeUnsaved(ctx, page, ptyId, rootPid, agent, unsavedToken, opts = {}) {
  await writePty(page, ptyId, 'draft ')
  await sleep(350)
  await writePty(page, ptyId, '\x07')
  const dead = Date.now() + 20_000
  let info = null
  while (Date.now() < dead) {
    const t = findAgentAndEditorPids(rootPid, agent)
    if (t.editorRow) {
      info = t
      break
    }
    await sleep(250)
  }
  if (!info?.editorRow) {
    throw new Error(`Prompt editor did not open for ${agent} (rootPid=${rootPid})`)
  }
  await sleep(700)

  if (opts.notepad) {
    const npCtl = path.join(ctx.binDir, 'notepad-ctl.ps1')
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', npCtl, '-Pid', String(info.editorRow.pid), '-Action', 'append', '-Text', unsavedToken],
      { encoding: 'utf8', timeout: 10_000 }
    )
    return { ...info, notepadBeforeText: out }
  }

  await writePty(page, ptyId, `A${unsavedToken}\x1b`)
  await sleep(500)
  return info
}

async function saveAndCloseEditor(ctx, page, ptyId, editorPid, opts = {}) {
  if (opts.notepad) {
    const npCtl = path.join(ctx.binDir, 'notepad-ctl.ps1')
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', npCtl, '-Pid', String(editorPid), '-Action', 'save-close'],
      { encoding: 'utf8', timeout: 10_000 }
    )
  } else {
    await writePty(page, ptyId, '\x1b:wq\r')
  }
  const dead = Date.now() + 15_000
  while (Date.now() < dead) {
    if (!isPidAlive(getProcessTable(), editorPid)) break
    await sleep(200)
  }
  await sleep(900)
}

async function switchAccountUI(page, agent, targetLabel, dialogChoice = 'Restart') {
  await dismissPopups(page)
  const ariaLabel =
    agent === 'claude'
      ? 'Open Claude details and account switcher'
      : agent === 'codex'
        ? 'Open Codex details and account switcher'
        : 'Open Antigravity details and account switcher'

  const openMenu = async () => {
    await page.keyboard.press('Escape').catch(() => {})
    await sleep(200)
    const trigger = page.locator(`button[aria-label*="${ariaLabel}" i]`).first()
    if (await trigger.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
      await trigger.click({ force: true })
    } else {
      const usageBtn = page.locator('button[aria-label="Usage"]').first()
      await usageBtn.waitFor({ state: 'visible', timeout: 6000 })
      await usageBtn.click({ force: true })
      await sleep(300)
      const labelName = agent === 'claude' ? 'Claude' : agent === 'codex' ? 'Codex' : 'Antigravity'
      const sub = page.locator(`[data-slot="dropdown-menu-sub-trigger"]:has-text("${labelName}")`).first()
      if (await sub.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
        await sub.hover({ force: true })
        await sleep(300)
      }
    }
    await sleep(400)
  }

  let clicked = false
  for (let attempt = 0; attempt < 2 && !clicked; attempt++) {
    await openMenu()
    const item = page
      .locator(
        `[role="menu"] [role="menuitem"]:has-text("${targetLabel}"), [role="menu"] [role="menuitemradio"]:has-text("${targetLabel}"), [role="menu"] button:has-text("${targetLabel}")`
      )
      .first()
    if (await item.waitFor({ state: 'visible', timeout: 6000 }).then(() => true, () => false)) {
      await item.click({ force: true })
      clicked = true
    }
  }
  if (!clicked) {
    const dump = await page
      .evaluate(() => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((e) => e.textContent?.trim()))
      .catch(() => [])
    throw new Error(`Could not find account menu item "${targetLabel}" for ${agent}; seen=${JSON.stringify(dump)}`)
  }
  await sleep(700)

  if (dialogChoice !== 'None') {
    const dialog = page.locator('[role="dialog"]').last()
    if (await dialog.isVisible().catch(() => false)) {
      const btnRe = dialogChoice === 'Keep' ? /Keep old|Keep running|Keep/i : /^Restart|Restart all|Restart/i
      const btn = dialog.locator('button:visible').filter({ hasText: btnRe }).first()
      if (await btn.isVisible().catch(() => false)) {
        await btn.click({ force: true })
      }
    }
    await sleep(400)
  }
}

// Tracks in-place pane restart: paneKey stays the same while ptyId, rootPid, and agentPid all update!
async function waitForPaneRestart(page, paneKey, oldPtyId, oldAgentPid, agent, timeoutMs = 35_000) {
  const dead = Date.now() + timeoutMs
  while (Date.now() < dead) {
    const ptys = await getPtys(page)
    const cur =
      (paneKey && ptys.find((p) => p.paneKey === paneKey && p.id !== oldPtyId)) ||
      (paneKey && ptys.find((p) => p.paneKey === paneKey)) ||
      ptys.find((p) => p.id === oldPtyId)
    if (cur) {
      const curRootPid = cur.pid ?? cur.rootProcessId
      if (curRootPid) {
        const tree = findAgentAndEditorPids(curRootPid, agent)
        if (tree.agentPid && (cur.id !== oldPtyId || tree.agentPid !== oldAgentPid)) {
          return { ptyId: cur.id, rootPid: curRootPid, agentPid: tree.agentPid }
        }
      }
    }
    await sleep(300)
  }
  return null
}

async function provePackagedTerminalHost(ctx) {
  const rows = getProcessTable()
  const hostRows = rows.filter(
    (r) => /orca-terminal-host/i.test(r.cmd) && (r.cmd.includes(ctx.userData) || r.cmd.includes('pty-host'))
  )
  const nodePtyRows = rows.filter((r) => /node-pty/i.test(r.cmd))
  const live = hostRows.map((r) => {
    const execPath = resolveExecPath(r.pid, r.execPath || TERM_HOST_BIN)
    let sha = null
    if (execPath && fs.existsSync(execPath)) {
      try {
        sha = sha256File(execPath)
      } catch {}
    }
    return { pid: r.pid, ppid: r.ppid, execPath, sha256: sha, shaMatch: sha === TERM_HOST_SHA }
  })
  return {
    expectedPath: TERM_HOST_BIN,
    expectedSha: TERM_HOST_SHA,
    liveHostCount: live.length,
    live,
    nodePtyCount: nodePtyRows.length,
    ok: live.some((x) => x.shaMatch) && nodePtyRows.length === 0
  }
}

async function runCase1(buildTag, agent, opts = {}) {
  const caseId = `${buildTag}-case1-${agent}${opts.suffix || ''}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, {
    mockPort,
    claudePolicy: 'restart',
    agyPolicy: 'restart',
    nativeClaudeLayout: opts.nativeClaudeLayout === true
  })
  ctx.mockPort = mockPort
  const app = await launchApp(ctx, { editor: opts.editor, seedAgy: agent === 'antigravity' })
  const evidence = { caseId, buildTag, agent, editor: opts.editor || BINS.vimBin }
  try {
    const p1 = await launchAgentPane(ctx, app.page, agent, ctx.repoMain, `C1_T1_${agent}`)
    evidence.initial = {
      ptyId: p1.ptyId,
      paneKey: p1.paneKey,
      rootPid: p1.rootPid,
      agentPid: p1.agentPid,
      agentCmd: p1.agentCmd,
      convId: p1.convId,
      account: p1.turn1.account
    }
    if (buildTag === 'head' && agent === 'claude' && !opts.suffix) {
      evidence.terminalHostProof = await provePackagedTerminalHost(ctx)
    }

    const unsavedToken = `UNSAVED_${buildTag.toUpperCase()}_${agent.toUpperCase()}_${Date.now().toString().slice(-4)}`
    const ed = await openPromptEditorAndTypeUnsaved(ctx, app.page, p1.ptyId, p1.rootPid, agent, unsavedToken, {
      notepad: opts.notepad
    })
    const diskBefore = ed.promptFile && fs.existsSync(ed.promptFile) ? fs.readFileSync(ed.promptFile, 'utf8') : null
    evidence.editorOpen = {
      editorPid: ed.editorRow.pid,
      editorCmd: ed.editorRow.cmd,
      promptFile: ed.promptFile,
      unsavedAbsentOnDisk: diskBefore !== null ? !diskBefore.includes(unsavedToken) : true
    }

    await clearToasts(app.page)
    const labelB =
      agent === 'claude'
        ? 'claude-b@example.invalid'
        : agent === 'codex'
          ? 'beta@example.invalid'
          : 'agy-b@example.invalid'
    const labelA =
      agent === 'claude'
        ? 'claude-a@example.invalid'
        : agent === 'codex'
          ? 'alpha@example.invalid'
          : 'agy-a@example.invalid'
    await switchAccountUI(app.page, agent, labelB, 'Restart')
    await sleep(4000)

    const rowsAfter = getProcessTable()
    const toastsAfter = await getToasts(app.page)
    const held = heldMessages(toastsAfter)
    const agentAlive = isPidAlive(rowsAfter, p1.agentPid)
    const editorAlive = isPidAlive(rowsAfter, ed.editorRow.pid)
    const diskAfterSwitch = ed.promptFile && fs.existsSync(ed.promptFile) ? fs.readFileSync(ed.promptFile, 'utf8') : null

    evidence.afterSwitch = {
      agentAlive,
      editorAlive,
      heldCount: held.length,
      heldMessages: held,
      allToasts: toastsAfter,
      diskStillUnsaved: diskAfterSwitch !== null ? !diskAfterSwitch.includes(unsavedToken) : null,
      orcaRecords: inspectOrcaRecords(ctx)
    }

    if (buildTag === 'base') {
      const restarted = await waitForPaneRestart(app.page, p1.paneKey, p1.ptyId, p1.agentPid, agent, 20_000)
      const curPty = restarted?.ptyId || p1.ptyId
      const fromAfter = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
      const verifyMarker = `BASE_AFTER_${agent}`
      await sleep(2000)
      await writePty(app.page, curPty, `Verify [M=${verifyMarker}]`)
      await sleep(300)
      await writePty(app.page, curPty, '\r')
      let verifyTurn = null
      try {
        verifyTurn = await waitForTurn(ctx, agent, fromAfter, verifyMarker, 25_000)
      } catch {}
      const promptContainedUnsaved = verifyTurn
        ? String(verifyTurn.lastUser || verifyTurn.text || '').includes(unsavedToken)
        : false
      const textLost =
        !editorAlive &&
        !agentAlive &&
        evidence.afterSwitch.diskStillUnsaved !== false &&
        !promptContainedUnsaved
      evidence.baseLossProof = {
        editorKilled: !editorAlive,
        agentRestarted: !agentAlive,
        newPtyId: restarted?.ptyId || null,
        diskStillUnsaved: evidence.afterSwitch.diskStillUnsaved,
        verifyTurnAccount: verifyTurn?.account || null,
        promptContainedUnsaved,
        textLost
      }
      evidence.pass = Boolean(textLost)
      return evidence
    }

    if (opts.notepad && editorAlive) {
      const npCtl = path.join(ctx.binDir, 'notepad-ctl.ps1')
      const npText = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', npCtl, '-Pid', String(ed.editorRow.pid), '-Action', 'read'],
        { encoding: 'utf8', timeout: 10_000 }
      )
      evidence.afterSwitch.notepadTextIntact = npText.includes(unsavedToken)
    }

    await saveAndCloseEditor(ctx, app.page, p1.ptyId, ed.editorRow.pid, { notepad: opts.notepad })
    const screenWait = await waitForScreen(app.page, p1.ptyId, new RegExp(unsavedToken), 10_000)
    const fromIdx2 = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
    await writePty(app.page, p1.ptyId, '\r')
    const turn2 = await waitForTurn(ctx, agent, fromIdx2, unsavedToken, 35_000)
    await sleep(1500)
    evidence.afterSave = {
      textSeenInPrompt: screenWait.matched,
      turn2Account: turn2.account,
      turn2HadUnsavedText: String(turn2.lastUser || turn2.text || '').includes(unsavedToken)
    }

    // Trigger next switch or Restart -> moves terminal to B in the SAME conversation!
    if (agent === 'codex') {
      const restartBtn = app.page
        .locator('[role="dialog"]:has-text("Codex account switched") button:visible')
        .filter({ hasText: /^Restart$/i })
        .first()
      await restartBtn.waitFor({ state: 'visible', timeout: 10_000 })
      await restartBtn.click({ force: true })
    } else {
      await switchAccountUI(app.page, agent, labelA, 'Keep')
      await sleep(1200)
      await switchAccountUI(app.page, agent, labelB, 'Restart')
    }
    const moved = await waitForPaneRestart(app.page, p1.paneKey, p1.ptyId, p1.agentPid, agent, 35_000)
    await sleep(3000)
    const activePty = moved?.ptyId || p1.ptyId
    const fromIdx3 = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
    const m3 = `C1_AFTER_MOVE_${agent}`
    await writePty(app.page, activePty, `Next [M=${m3}]`)
    await sleep(300)
    await writePty(app.page, activePty, '\r')
    const turn3 = await waitForTurn(ctx, agent, fromIdx3, m3, 45_000)
    const convAfter = await getConversationId(ctx, agent, p1.paneKey)
    const sameConv =
      (p1.convId && convAfter && p1.convId === convAfter) ||
      (agent !== 'antigravity' && (turn3.userTurnCount || 0) >= 3) ||
      (agent === 'antigravity' && turn3.conversationId === p1.convId && turn3.resumed === true)

    evidence.afterNextMove = {
      movedPtyId: moved?.ptyId || null,
      newAgentPid: moved?.agentPid || null,
      pidChanged: Boolean(moved && moved.agentPid !== p1.agentPid),
      turn3Account: turn3.account,
      turn3UserTurnCount: turn3.userTurnCount || null,
      convBefore: p1.convId,
      convAfter: convAfter || turn3.conversationId || null,
      sameConv
    }

    const nativeOk = !opts.nativeClaudeLayout || /\.local\/share\/claude\/versions\/2\.1\.358/.test(p1.agentCmd || '')
    evidence.pass = Boolean(
      agentAlive &&
        editorAlive &&
        held.length === 1 &&
        evidence.afterSave.turn2HadUnsavedText &&
        evidence.afterNextMove.pidChanged &&
        turn3.account === 'B' &&
        sameConv &&
        nativeOk &&
        (!opts.notepad || evidence.afterSwitch.notepadTextIntact)
    )
    return evidence
  } finally {
    await app.stop()
  }
}

async function waitForLimitSignal(ctx, agent, fromIdx, timeoutMs = 25_000) {
  const dead = Date.now() + timeoutMs
  while (Date.now() < dead) {
    if (agent === 'antigravity') {
      const evs = readJsonl(ctx.agyLogPath).slice(fromIdx)
      const hit = evs.find((e) => e.event === 'tui/quota_refusal')
      if (hit) return hit
    } else {
      const evs = readJsonl(ctx.serverLogPath).slice(fromIdx)
      const hit = evs.find((e) => e.provider === agent && e.status === 429)
      if (hit) return hit
    }
    await sleep(100)
  }
  throw new Error(`Timeout waiting for ${agent} limit signal`)
}

async function runCase2(agent) {
  const caseId = `head-case2-${agent}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, {
    mockPort,
    autoSwitch: true,
    codexShareHistory: true,
    claudePolicy: 'restart',
    agyPolicy: 'restart',
    seedFallbackCooldowns: agent === 'claude' || agent === 'codex' ? agent : undefined,
    claudeUsageProxy: agent === 'claude',
    codexUsageProxy: agent === 'codex'
  })
  ctx.mockPort = mockPort
  const app = await launchApp(ctx, { seedAgy: agent === 'antigravity' })
  const evidence = { caseId, agent }
  try {
    const p1 = await launchAgentPane(ctx, app.page, agent, ctx.repoMain, `C2_T1_${agent}`)
    evidence.initial = {
      ptyId: p1.ptyId,
      paneKey: p1.paneKey,
      rootPid: p1.rootPid,
      agentPid: p1.agentPid,
      convId: p1.convId
    }

    const delayMarker = path.join(ctx.tmpDir, 'agy-stop-delayed.flag')
    if (agent === 'antigravity') {
      fs.writeFileSync(
        ctx.agyScenarioPath,
        JSON.stringify({
          limitedAccounts: ['A'],
          mcpScript: null,
          stopHookDelayMs: 5500,
          stopHookDelayMarker: delayMarker
        })
      )
    } else {
      fs.writeFileSync(
        ctx.flagPath,
        JSON.stringify({
          claude: agent === 'claude' ? ['A'] : [],
          codex: agent === 'codex' ? ['A'] : [],
          usageDelayMs: 6500
        })
      )
    }

    await clearToasts(app.page)
    const fromLim1 = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
    await writePty(app.page, p1.ptyId, `HitLimit [M=C2_LIMIT_1_${agent}]`)
    await sleep(300)
    await writePty(app.page, p1.ptyId, '\r')

    // Wait for 429 / quota refusal; while Orca's account switch checks backup usage (6.5s delay), open Ctrl+G on the idle pane!
    await waitForLimitSignal(ctx, agent, fromLim1, 25_000)
    await sleep(500)
    const unsavedToken = `AUTO_UNSAVED_${agent.toUpperCase()}_${Date.now().toString().slice(-4)}`
    const ed = await openPromptEditorAndTypeUnsaved(ctx, app.page, p1.ptyId, p1.rootPid, agent, unsavedToken)
    evidence.editorOpen = { editorPid: ed.editorRow.pid, promptFile: ed.promptFile }

    // Wait for the delayed usage check + automatic switch + held-for-unsent-text toast.
    const toastDead = Date.now() + 20_000
    let toastsAfter = []
    let held = []
    while (Date.now() < toastDead) {
      toastsAfter = await getToasts(app.page)
      held = heldMessages(toastsAfter)
      if (held.length >= 1) break
      await sleep(350)
    }
    await sleep(1500)
    toastsAfter = await getToasts(app.page)
    held = heldMessages(toastsAfter)

    const rowsAfter = getProcessTable()
    const agentAlive = isPidAlive(rowsAfter, p1.agentPid)
    const editorAlive = isPidAlive(rowsAfter, ed.editorRow.pid)
    const diskAfter = ed.promptFile && fs.existsSync(ed.promptFile) ? fs.readFileSync(ed.promptFile, 'utf8') : null

    evidence.afterAutoSwitch = {
      agentAlive,
      editorAlive,
      heldCount: held.length,
      heldMessages: held,
      allToasts: toastsAfter,
      diskStillUnsaved: diskAfter !== null ? !diskAfter.includes(unsavedToken) : null
    }

    // Clear usage delay, save & close editor, submit prompt -> hits limit on A again -> moves to B and continues!
    if (agent === 'antigravity') {
      fs.writeFileSync(ctx.agyScenarioPath, JSON.stringify({ limitedAccounts: ['A'], mcpScript: null }))
    } else {
      fs.writeFileSync(
        ctx.flagPath,
        JSON.stringify({ claude: agent === 'claude' ? ['A'] : [], codex: agent === 'codex' ? ['A'] : [], usageDelayMs: 0 })
      )
    }
    await saveAndCloseEditor(ctx, app.page, p1.ptyId, ed.editorRow.pid)
    const screenWait = await waitForScreen(app.page, p1.ptyId, new RegExp(unsavedToken), 10_000)
    const fromIdx = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
    await writePty(app.page, p1.ptyId, '\r')

    const p1Moved = await waitForPaneRestart(app.page, p1.paneKey, p1.ptyId, p1.agentPid, agent, 45_000)
    await sleep(3000)
    let continuedOnB = false
    const dead = Date.now() + 25_000
    while (Date.now() < dead) {
      if (agent === 'antigravity') {
        const evs = readJsonl(ctx.agyLogPath).slice(fromIdx)
        if (evs.some((e) => e.event === 'tui/prompt' && e.account === 'B' && e.conversationId === p1.convId)) {
          continuedOnB = true
          break
        }
      } else {
        const evs = readJsonl(ctx.serverLogPath).slice(fromIdx)
        if (evs.some((e) => e.provider === agent && e.account === 'B' && e.status === 200)) {
          continuedOnB = true
          break
        }
      }
      await sleep(300)
    }

    evidence.afterCloseAndNextLimit = {
      textSeenInPrompt: screenWait.matched,
      p1Moved,
      continuedOnB
    }

    evidence.pass = Boolean(
      agentAlive &&
        editorAlive &&
        held.length >= 1 &&
        p1Moved &&
        continuedOnB
    )
    return evidence
  } finally {
    await app.stop()
  }
}

async function runCase3(shareHistory) {
  const caseId = `head-case3-codex-share-${shareHistory ? 'on' : 'off'}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, { mockPort, codexShareHistory: shareHistory })
  ctx.mockPort = mockPort
  const app = await launchApp(ctx)
  const evidence = { caseId, shareHistory }
  try {
    const p1 = await launchAgentPane(ctx, app.page, 'codex', ctx.repoMain, `C3_T1_${shareHistory}`)
    const unsavedToken = `CHIP_UNSAVED_${shareHistory ? 'ON' : 'OFF'}`
    const ed = await openPromptEditorAndTypeUnsaved(ctx, app.page, p1.ptyId, p1.rootPid, 'codex', unsavedToken)

    // Switch Codex A -> B leaving CodexRestartChip open in the window!
    await clearToasts(app.page)
    await switchAccountUI(app.page, 'codex', 'beta@example.invalid', 'None')

    const chipDialog = app.page.locator('[role="dialog"]:has-text("Codex account switched")').first()
    await chipDialog.waitFor({ state: 'visible', timeout: 10_000 })
    const restartBtn = chipDialog.locator('button:visible').filter({ hasText: /^Restart$/i }).first()
    await restartBtn.waitFor({ state: 'visible', timeout: 8000 })
    await restartBtn.click({ force: true })
    await sleep(4000)

    const rowsAfter = getProcessTable()
    const toastsAfter = await getToasts(app.page)
    const held = heldMessages(toastsAfter)
    const agentAlive = isPidAlive(rowsAfter, p1.agentPid)
    const editorAlive = isPidAlive(rowsAfter, ed.editorRow.pid)

    evidence.afterRestartClick = { agentAlive, editorAlive, heldCount: held.length, heldMessages: held }

    // Close editor, submit text, click Restart again -> moves to B!
    await saveAndCloseEditor(ctx, app.page, p1.ptyId, ed.editorRow.pid)
    await writePty(app.page, p1.ptyId, '\r')
    await sleep(1800)
    const restartBtn2 = app.page
      .locator('[role="dialog"]:has-text("Codex account switched") button:visible')
      .filter({ hasText: /^Restart$/i })
      .first()
    await restartBtn2.waitFor({ state: 'visible', timeout: 8000 })
    await restartBtn2.click({ force: true })
    const moved = await waitForPaneRestart(app.page, p1.paneKey, p1.ptyId, p1.agentPid, 'codex', 30_000)
    evidence.afterCloseRestart = { moved, newPid: moved?.agentPid || null }

    evidence.pass = Boolean(agentAlive && editorAlive && held.length === 1 && moved)
    return evidence
  } finally {
    await app.stop()
  }
}

async function runCase4(agent) {
  const caseId = `head-case4-${agent}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, {
    mockPort,
    enableMcp: true,
    claudePolicy: 'restart',
    agyPolicy: 'restart'
  })
  ctx.mockPort = mockPort

  const fakePromptFile =
    agent === 'claude'
      ? path.join(ctx.tmpDir, 'claude-prompt-11111111-1111-4111-8111-111111111111.md')
      : agent === 'codex'
        ? path.join(ctx.tmpDir, 'editor', '.tmpAb12Cd.md')
        : path.join(ctx.tmpDir, 'antigravity-prompt-123456789.txt')
  fs.mkdirSync(path.dirname(fakePromptFile), { recursive: true })
  fs.writeFileSync(fakePromptFile, 'decoy prompt file viewed in shell background\n')

  const app = await launchApp(ctx, { bgViewerFile: fakePromptFile, seedAgy: agent === 'antigravity' })
  const evidence = { caseId, agent, fakePromptFile }
  try {
    const p1 = await launchAgentPane(ctx, app.page, agent, ctx.repoMain, `C4_T1_${agent}`)
    await sleep(1500)
    const tree = findAgentAndEditorPids(p1.rootPid, agent)
    evidence.beforeSwitch = {
      rootPid: p1.rootPid,
      agentPid: p1.agentPid,
      mcpPid: tree.mcpRow?.pid || null,
      mcpCmd: tree.mcpRow?.cmd || null,
      bgViewerPid: tree.bgViewerRow?.pid || null,
      bgViewerCmd: tree.bgViewerRow?.cmd || null,
      editorOpen: Boolean(tree.editorRow)
    }

    await clearToasts(app.page)
    const labelB =
      agent === 'claude'
        ? 'claude-b@example.invalid'
        : agent === 'codex'
          ? 'beta@example.invalid'
          : 'agy-b@example.invalid'
    await switchAccountUI(app.page, agent, labelB, 'Restart')
    const moved = await waitForPaneRestart(app.page, p1.paneKey, p1.ptyId, p1.agentPid, agent, 35_000)
    await sleep(2500)
    const toasts = await getToasts(app.page)
    const held = heldMessages(toasts)

    const activePty = moved?.ptyId || p1.ptyId
    const fromIdx2 = agent === 'antigravity' ? readJsonl(ctx.agyLogPath).length : readJsonl(ctx.serverLogPath).length
    const m2 = `C4_T2_${agent}`
    await writePty(app.page, activePty, `AfterMove [M=${m2}]`)
    await sleep(300)
    await writePty(app.page, activePty, '\r')
    const turn2 = await waitForTurn(ctx, agent, fromIdx2, m2, 45_000)

    evidence.afterSwitch = {
      moved,
      turn2Account: turn2.account,
      heldCount: held.length,
      heldMessages: held
    }

    evidence.pass = Boolean(
      evidence.beforeSwitch.mcpPid &&
        evidence.beforeSwitch.bgViewerPid &&
        !evidence.beforeSwitch.editorOpen &&
        moved &&
        turn2.account === 'B' &&
        held.length === 0
    )
    return evidence
  } finally {
    await app.stop()
  }
}

async function runCase5(agent) {
  const caseId = `head-case5-${agent}`
  log(`=== ${caseId} ===`)
  const mockPort = await freePort()
  const ctx = prepareEnvironment(caseId, {
    mockPort,
    autoSwitch: agent === 'codex',
    codexShareHistory: true,
    claudePolicy: 'restart',
    agyPolicy: 'restart',
    seedFallbackCooldowns: agent === 'codex' ? 'codex' : undefined,
    codexUsageProxy: agent === 'codex'
  })
  ctx.mockPort = mockPort
  const app = await launchApp(ctx, { seedAgy: agent === 'antigravity' })
  const evidence = { caseId, agent }
  try {
    const pHidden = await launchAgentPane(ctx, app.page, agent, ctx.repoHidden, `C5_HID_${agent}`, {
      unshown: true
    })
    const isShownInWindow = await app.page.evaluate((ptyId) => {
      const s = window.__store?.getState?.()
      if (!s) return null
      for (const tabs of Object.values(s.tabsByWorktree || {})) {
        for (const tab of tabs || []) {
          if (tab.ptyId === ptyId) return true
          if ((s.ptyIdsByTabId?.[tab.id] || []).includes(ptyId)) return true
        }
      }
      return false
    }, pHidden.ptyId)

    const unsavedToken = `HIDDEN_UNSAVED_${agent.toUpperCase()}`
    let ed = null
    await clearToasts(app.page)
    if (agent === 'codex') {
      const fromLim = readJsonl(ctx.serverLogPath).length
      fs.writeFileSync(ctx.flagPath, JSON.stringify({ claude: [], codex: ['A'], usageDelayMs: 6500 }))
      await writePty(app.page, pHidden.ptyId, 'Limit [M=C5_CODEX_LIM]')
      await sleep(300)
      await writePty(app.page, pHidden.ptyId, '\r')
      await waitForLimitSignal(ctx, 'codex', fromLim, 25_000)
      await sleep(500)
      ed = await openPromptEditorAndTypeUnsaved(
        ctx,
        app.page,
        pHidden.ptyId,
        pHidden.rootPid,
        agent,
        unsavedToken
      )
      const toastDead = Date.now() + 20_000
      while (Date.now() < toastDead) {
        if (heldMessages(await getToasts(app.page)).length >= 1) break
        await sleep(350)
      }
      await sleep(1500)
    } else {
      ed = await openPromptEditorAndTypeUnsaved(
        ctx,
        app.page,
        pHidden.ptyId,
        pHidden.rootPid,
        agent,
        unsavedToken
      )
      const labelB = agent === 'claude' ? 'claude-b@example.invalid' : 'agy-b@example.invalid'
      await switchAccountUI(app.page, agent, labelB, 'Restart')
      await sleep(4500)
    }

    evidence.beforeSwitch = {
      ptyId: pHidden.ptyId,
      rootPid: pHidden.rootPid,
      agentPid: pHidden.agentPid,
      editorPid: ed.editorRow.pid,
      isShownInWindow
    }

    const rowsAfter = getProcessTable()
    const toastsAfter = await getToasts(app.page)
    const held = heldMessages(toastsAfter)
    const agentAlive = isPidAlive(rowsAfter, pHidden.agentPid)
    const editorAlive = isPidAlive(rowsAfter, ed.editorRow.pid)

    evidence.afterSwitch = {
      agentAlive,
      editorAlive,
      heldCount: held.length,
      heldMessages: held,
      allToasts: toastsAfter
    }
    evidence.pass = Boolean(isShownInWindow === false && agentAlive && editorAlive && held.length >= 1)
    return evidence
  } finally {
    await app.stop()
  }
}

async function main() {
  const results = []
  const runSafe = async (name, fn) => {
    try {
      const res = await fn()
      results.push(res)
      fs.writeFileSync(path.join(OUT_DIR, `${name}.json`), JSON.stringify(res, null, 2))
      log(`RESULT ${name}: ${res.pass ? 'PASS' : 'FAIL'}`)
    } catch (err) {
      const failRes = { caseId: name, pass: false, error: String(err?.stack || err) }
      results.push(failRes)
      fs.writeFileSync(path.join(OUT_DIR, `${name}.json`), JSON.stringify(failRes, null, 2))
      log(`RESULT ${name}: ERROR ${err.message}`)
    }
  }

  swapBuildOut(HEAD_OUT_DIR)

  // Head Case 1: claude, codex, antigravity (+ native Claude layout on Mac/Linux; cmd /c & notepad on Windows)
  for (const agent of ['claude', 'codex', 'antigravity']) {
    await runSafe(`head-case1-${agent}`, () => runCase1('head', agent))
  }
  if (!IS_WIN) {
    await runSafe('head-case1-claude-native-layout', () =>
      runCase1('head', 'claude', { suffix: '-native-layout', nativeClaudeLayout: true })
    )
  }
  if (IS_WIN) {
    await runSafe('head-case1-codex-win-cmd', () =>
      runCase1('head', 'codex', {
        suffix: '-win-cmd',
        editor: `cmd /c ${path.join(WORK_DIR, 'runs', 'head-case1-codex-win-cmd', 'bin', 'edit-cmd.cmd')}`
      })
    )
    await runSafe('head-case1-claude-win-notepad', () =>
      runCase1('head', 'claude', {
        suffix: '-win-notepad',
        editor: 'notepad.exe',
        notepad: true
      })
    )
  }

  // Head Case 2: automatic switch after limit
  for (const agent of ['claude', 'antigravity', 'codex']) {
    await runSafe(`head-case2-${agent}`, () => runCase2(agent))
  }

  // Head Case 3: Codex window Restart button, history sharing ON and OFF
  await runSafe('head-case3-codex-share-on', () => runCase3(true))
  await runSafe('head-case3-codex-share-off', () => runCase3(false))

  // Head Case 4: MCP server below agent + background shell viewer (no editor open) -> moves as before
  for (const agent of ['claude', 'codex', 'antigravity']) {
    await runSafe(`head-case4-${agent}`, () => runCase4(agent))
  }

  // Head Case 5: Terminal no window shows -> held + message
  for (const agent of ['claude', 'antigravity', 'codex']) {
    await runSafe(`head-case5-${agent}`, () => runCase5(agent))
  }

  // Merge base Case 1: prove text is lost on merge base
  swapBuildOut(BASE_OUT_DIR)
  for (const agent of ['claude', 'codex', 'antigravity']) {
    await runSafe(`base-case1-${agent}`, () => runCase1('base', agent))
  }

  const passed = results.filter((r) => r.pass).length
  const summary = {
    platform: process.platform,
    arch: process.arch,
    headSha: HEAD_SHA,
    baseSha: BASE_SHA,
    passed,
    total: results.length,
    cases: results.map((r) => ({ caseId: r.caseId, pass: r.pass, error: r.error || null }))
  }
  fs.writeFileSync(path.join(OUT_DIR, 'summary.json'), JSON.stringify(summary, null, 2))
  log(`SUMMARY: ${passed}/${results.length} passed`)
  process.exit(0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
