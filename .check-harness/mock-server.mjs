#!/usr/bin/env node
// Local loopback mock server for terminal editor verification.
import http from 'node:http'
import tls from 'node:tls'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'

const [portArg, flagPath, logPath, tlsKeyPath, tlsCertPath] = process.argv.slice(2)
if (!portArg || !flagPath || !logPath) {
  console.error('Usage: node mock-server.mjs <port> <flagPath> <logPath> [tlsKey] [tlsCert]')
  process.exit(2)
}
const port = Number(portArg)
const BASE_RESET_AT = Math.floor(Date.now() / 1000) + 3600
const sawLimit429 = { claude: false, codex: false }
const delayedUsageOnce = { claude: false, codex: false }
const tlsCreds =
  tlsKeyPath && tlsCertPath && existsSync(tlsKeyPath) && existsSync(tlsCertPath)
    ? { key: readFileSync(tlsKeyPath), cert: readFileSync(tlsCertPath) }
    : null

function logEntry(entry) {
  appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
}

function decodeJwtPayload(token) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3) return null
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  } catch {
    return null
  }
}

function classifyTag(raw) {
  if (!raw || typeof raw !== 'string') return null
  const s = raw.toLowerCase()
  if (
    s.includes('acct-a') ||
    s.includes('acct_a') ||
    s.includes('alpha@example.invalid') ||
    s.includes('oauth-a') ||
    s.includes('test-claude-a') ||
    s.includes('test-codex-a') ||
    s.includes('claude-a@') ||
    s.endsWith('-a') ||
    s.endsWith('_a')
  ) {
    return 'A'
  }
  if (
    s.includes('acct-b') ||
    s.includes('acct_b') ||
    s.includes('beta@example.invalid') ||
    s.includes('oauth-b') ||
    s.includes('test-claude-b') ||
    s.includes('test-codex-b') ||
    s.includes('claude-b@') ||
    s.endsWith('-b') ||
    s.endsWith('_b')
  ) {
    return 'B'
  }
  if (
    s.includes('acct-c') ||
    s.includes('acct_c') ||
    s.includes('gamma@example.invalid') ||
    s.includes('oauth-c') ||
    s.includes('test-claude-c') ||
    s.includes('test-codex-c') ||
    s.includes('claude-c@') ||
    s.endsWith('-c') ||
    s.endsWith('_c')
  ) {
    return 'C'
  }
  if (
    s.includes('acct_system') ||
    s.includes('system@example.invalid') ||
    s.endsWith('/.codex') ||
    s.endsWith('\\.codex')
  ) {
    return 'System'
  }
  return null
}

function readFlags() {
  if (!flagPath || !existsSync(flagPath)) return { claude: [], codex: [], usageDelayMs: 0 }
  try {
    const parsed = JSON.parse(readFileSync(flagPath, 'utf8'))
    return {
      claude: Array.isArray(parsed.claude) ? parsed.claude.map((x) => String(x).toUpperCase()) : [],
      codex: Array.isArray(parsed.codex) ? parsed.codex.map((x) => String(x).toUpperCase()) : [],
      usageDelayMs: Number(parsed.usageDelayMs || 0)
    }
  } catch {
    return { claude: [], codex: [], usageDelayMs: 0 }
  }
}

function identifyAccount(req) {
  const codexHome = req.headers['x-test-codex-home']
  const fromCodexHome = classifyTag(Array.isArray(codexHome) ? codexHome[0] : codexHome)
  if (fromCodexHome) return fromCodexHome

  const chatgptAcct = req.headers['chatgpt-account-id']
  const fromHeader = classifyTag(Array.isArray(chatgptAcct) ? chatgptAcct[0] : chatgptAcct)
  if (fromHeader) return fromHeader

  const auth = req.headers.authorization
  const authStr = Array.isArray(auth) ? auth[0] : auth
  const bearer = authStr ? authStr.replace(/^Bearer\s+/i, '').trim() : ''
  const fromBearer = classifyTag(bearer)
  if (fromBearer) return fromBearer

  const jwt = decodeJwtPayload(bearer)
  if (jwt) {
    const authClaim = jwt['https://api.openai.com/auth'] ?? {}
    for (const candidate of [authClaim.chatgpt_account_id, jwt.email, jwt.sub]) {
      const tag = classifyTag(candidate)
      if (tag) return tag
    }
  }

  const apiKey = req.headers['x-api-key']
  const fromKey = classifyTag(Array.isArray(apiKey) ? apiKey[0] : apiKey)
  if (fromKey) return fromKey

  return 'unknown'
}

function compactText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(-1200)
}

function extractClaudeAllUsers(parsed) {
  if (!parsed || !Array.isArray(parsed.messages)) return []
  const out = []
  for (const msg of parsed.messages) {
    if (!msg || msg.role !== 'user') continue
    if (typeof msg.content === 'string') {
      const c = compactText(msg.content)
      if (c) out.push(c)
    } else if (Array.isArray(msg.content)) {
      const texts = msg.content
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text.trim())
        .filter(Boolean)
      const nonRem = texts.filter((t) => !t.startsWith('<system-reminder>'))
      const chosen = nonRem.length > 0 ? nonRem.join(' ') : texts.join(' ')
      if (chosen) out.push(compactText(chosen))
    }
  }
  return out
}

function extractCodexAllUsers(parsed) {
  if (!parsed) return []
  const inp = parsed.input
  if (typeof inp === 'string') {
    const c = compactText(inp)
    return c ? [c] : []
  }
  if (!Array.isArray(inp)) return []
  const texts = []
  for (const item of inp) {
    if (!item || item.role !== 'user') continue
    if (typeof item.content === 'string') {
      const t = item.content.trim()
      if (t) texts.push(t)
    } else if (Array.isArray(item.content)) {
      const parts = item.content
        .filter((c) => c && typeof c.text === 'string')
        .map((c) => c.text.trim())
        .filter(Boolean)
      if (parts.length > 0) texts.push(parts.join(' '))
    }
  }
  const nonWrapper = texts.filter(
    (t) =>
      !t.startsWith('<environment_context>') &&
      !t.startsWith('<permissions instructions>') &&
      !t.startsWith('<INSTRUCTIONS>') &&
      !t.startsWith('# AGENTS.md')
  )
  return (nonWrapper.length > 0 ? nonWrapper : texts).map(compactText)
}

function writeClaudeSse(res, model, text, resetAt) {
  const msgId = `msg_mock_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`
  const events = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model: model || 'claude-sonnet-4-6',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 1 }
        }
      }
    ],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 8 }
      }
    ],
    ['message_stop', { type: 'message_stop' }]
  ]
  const body = events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'anthropic-ratelimit-unified-status': 'allowed',
    'anthropic-ratelimit-unified-reset': String(resetAt),
    'anthropic-ratelimit-unified-5h-status': 'allowed',
    'anthropic-ratelimit-unified-5h-reset': String(resetAt),
    'anthropic-ratelimit-unified-5h-utilization': '0.05'
  })
  res.end(body)
}

function writeCodexSse(res, text) {
  const rid = `resp_mock_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`
  const mid = `msg_${rid}`
  const events = [
    ['response.created', { type: 'response.created', response: { id: rid, status: 'in_progress' } }],
    [
      'response.output_item.added',
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: mid, type: 'message', role: 'assistant', status: 'in_progress', content: [] }
      }
    ],
    [
      'response.content_part.added',
      {
        type: 'response.content_part.added',
        item_id: mid,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '' }
      }
    ],
    [
      'response.output_text.delta',
      {
        type: 'response.output_text.delta',
        item_id: mid,
        output_index: 0,
        content_index: 0,
        delta: text
      }
    ],
    [
      'response.output_text.done',
      {
        type: 'response.output_text.done',
        item_id: mid,
        output_index: 0,
        content_index: 0,
        text
      }
    ],
    [
      'response.content_part.done',
      {
        type: 'response.content_part.done',
        item_id: mid,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text }
      }
    ],
    [
      'response.output_item.done',
      {
        type: 'response.output_item.done',
        output_index: 0,
        item: {
          id: mid,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text }]
        }
      }
    ],
    [
      'response.completed',
      {
        type: 'response.completed',
        response: {
          id: rid,
          status: 'completed',
          output: [
            {
              id: mid,
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text }]
            }
          ],
          usage: {
            input_tokens: 12,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 8,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 20
          }
        }
      }
    ]
  ]
  const body = events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'content-length': String(Buffer.byteLength(body))
  })
  res.end(body)
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const urlPath = (req.url || '/').split('?')[0]
    let parsed = null
    if (rawBody) {
      try {
        parsed = JSON.parse(rawBody)
      } catch {
        parsed = null
      }
    }
    const account = identifyAccount(req)
    const flags = readFlags()
    const resetAt = BASE_RESET_AT

    if (req.method === 'HEAD') {
      res.writeHead(200)
      res.end()
      return
    }

    if (req.method === 'POST' && urlPath.endsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: 12 }))
      return
    }

    if (req.method === 'POST' && urlPath.includes('/v1/messages')) {
      const allUsers = extractClaudeAllUsers(parsed)
      const lastUser = allUsers.length > 0 ? allUsers[allUsers.length - 1] : ''
      const shouldLimit = flags.claude.includes(account)
      if (shouldLimit) {
        sawLimit429.claude = true
        logEntry({
          provider: 'claude',
          method: req.method,
          url: urlPath,
          account,
          status: 429,
          limited: true,
          lastUser,
          userTurnCount: allUsers.length
        })
        res.writeHead(429, {
          'content-type': 'application/json',
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-representative-claim': 'five_hour',
          'anthropic-ratelimit-unified-reset': String(resetAt),
          'anthropic-ratelimit-unified-5h-status': 'rejected',
          'anthropic-ratelimit-unified-5h-reset': String(resetAt),
          'anthropic-ratelimit-unified-5h-utilization': '1.0',
          'anthropic-ratelimit-unified-overage-status': 'rejected',
          'anthropic-ratelimit-unified-overage-disabled-reason': 'org_level_disabled',
          'x-should-retry': 'false'
        })
        res.end(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'rate_limit_error',
              message: "This request would exceed your account's rate limit."
            }
          })
        )
        return
      }
      const replyText = `Mock Claude reply from account ${account}.`
      logEntry({
        provider: 'claude',
        method: req.method,
        url: urlPath,
        account,
        status: 200,
        limited: false,
        lastUser,
        allUserTexts: allUsers,
        userTurnCount: allUsers.length
      })
      if (parsed && parsed.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: `msg_mock_${Date.now()}`,
            type: 'message',
            role: 'assistant',
            model: parsed.model || 'claude-sonnet-4-6',
            content: [{ type: 'text', text: replyText }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 12, output_tokens: 8 }
          })
        )
        return
      }
      writeClaudeSse(res, parsed?.model, replyText, resetAt)
      return
    }

    if (req.method === 'POST' && urlPath.endsWith('/responses')) {
      const allUsers = extractCodexAllUsers(parsed)
      const lastUser = allUsers.length > 0 ? allUsers[allUsers.length - 1] : ''
      const shouldLimit = flags.codex.includes(account)
      const codexHome = req.headers['x-test-codex-home'] || null
      if (shouldLimit) {
        sawLimit429.codex = true
        logEntry({
          provider: 'codex',
          method: req.method,
          url: urlPath,
          account,
          codexHome,
          status: 429,
          limited: true,
          lastUser,
          userTurnCount: allUsers.length
        })
        res.writeHead(429, {
          'content-type': 'application/json',
          'x-codex-primary-used-percent': '100',
          'x-codex-primary-window-minutes': '300',
          'x-codex-primary-reset-at': String(resetAt),
          'x-codex-secondary-used-percent': '5',
          'x-codex-secondary-window-minutes': '10080'
        })
        res.end(
          JSON.stringify({
            error: {
              type: 'usage_limit_reached',
              message: 'The usage limit has been reached',
              plan_type: 'plus',
              resets_at: resetAt,
              resets_in_seconds: Math.max(1, resetAt - Math.floor(Date.now() / 1000))
            }
          })
        )
        return
      }
      const replyText = `Mock Codex reply from account ${account}.`
      logEntry({
        provider: 'codex',
        method: req.method,
        url: urlPath,
        account,
        codexHome,
        status: 200,
        limited: false,
        lastUser,
        allUserTexts: allUsers,
        userTurnCount: allUsers.length
      })
      writeCodexSse(res, replyText)
      return
    }

    if (req.method === 'GET' && (urlPath.includes('/wham/usage') || urlPath.endsWith('/usage'))) {
      const isClaude = urlPath.includes('/api/oauth/usage')
      const provider = isClaude ? 'claude' : 'codex'
      const shouldLimit = isClaude ? flags.claude.includes(account) : flags.codex.includes(account)
      const usageResetAt = shouldLimit ? resetAt : resetAt + 18000
      const respondUsage = () => {
        logEntry({ provider, method: 'GET', url: urlPath, account, status: 200, limited: shouldLimit })
        if (isClaude) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              five_hour: { utilization: shouldLimit ? 100 : 5, resets_at: new Date(usageResetAt * 1000).toISOString() },
              seven_day: { utilization: 5, resets_at: new Date((usageResetAt + 86400) * 1000).toISOString() }
            })
          )
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            plan_type: 'plus',
            rate_limit: {
              primary_window: {
                used_percent: shouldLimit ? 100 : 5,
                limit_window_seconds: 18000,
                reset_at: usageResetAt,
                reset_after_seconds: Math.max(1, usageResetAt - Math.floor(Date.now() / 1000))
              },
              secondary_window: {
                used_percent: 5,
                limit_window_seconds: 604800,
                reset_at: usageResetAt + 86400,
                reset_after_seconds: 86400
              }
            }
          })
        )
      }
      if (flags.usageDelayMs > 0 && sawLimit429[provider] && !delayedUsageOnce[provider] && !shouldLimit) {
        delayedUsageOnce[provider] = true
        logEntry({ provider, event: 'usage_delay_start', account, delayMs: flags.usageDelayMs })
        setTimeout(respondUsage, Math.min(flags.usageDelayMs, 15_000))
        return
      }
      respondUsage()
      return
    }

    if (req.method === 'GET' && /\/accounts\/check\b/.test(urlPath)) {
      const acctId = req.headers['chatgpt-account-id'] || (account === 'C' ? 'acct_c' : account === 'B' ? 'acct_b' : 'acct_a')
      const origin = `http://127.0.0.1:${port}`
      const entry = {
        account_id: acctId,
        id: acctId,
        name: null,
        structure: 'personal',
        plan_type: 'plus',
        is_deactivated: false,
        can_access_with_session: true,
        is_fedramp_compliant_workspace: false,
        workspace_backend_origin: origin
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          accounts: { [acctId]: { ...entry, account: entry, features: [], entitlement: {} } },
          workspace_backend_origin: origin,
          account_ordering: [acctId]
        })
      )
      return
    }

    if (urlPath.includes('/event_logging') || urlPath.includes('/telemetry')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not_found', path: urlPath }))
  })
})

server.on('connect', (req, clientSocket, head) => {
  if (!tlsCreds) {
    clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    clientSocket.end()
    return
  }
  clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  const tlsSock = new tls.TLSSocket(clientSocket, {
    isServer: true,
    key: tlsCreds.key,
    cert: tlsCreds.cert
  })
  if (head && head.length) tlsSock.unshift(head)
  let buf = ''
  let handled = false
  tlsSock.on('data', (chunk) => {
    if (handled) return
    buf += chunk.toString('utf8')
    const idx = buf.indexOf('\r\n\r\n')
    if (idx === -1) return
    handled = true
    const lines = buf.slice(0, idx).split('\r\n')
    const reqLine = lines[0] || ''
    const parts = reqLine.split(' ')
    const urlPath = (parts[1] || '/').split('?')[0]
    const hdrs = {}
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i].indexOf(':')
      if (c > 0) hdrs[lines[i].slice(0, c).trim().toLowerCase()] = lines[i].slice(c + 1).trim()
    }
    const account = identifyAccount({ headers: hdrs })
    const flags = readFlags()
    const isCodex = urlPath.includes('/wham/usage') || urlPath.includes('/accounts/check') || String(req.url || '').includes('chatgpt.com')
    const provider = isCodex ? 'codex' : 'claude'
    const shouldLimit = isCodex ? flags.codex.includes(account) : flags.claude.includes(account)
    const usageResetAt = shouldLimit ? BASE_RESET_AT : BASE_RESET_AT + 18000
    const sendReply = () => {
      logEntry({ provider, method: 'GET', url: urlPath, account, status: 200, limited: shouldLimit, viaConnect: true })
      let payload
      if (isCodex && urlPath.includes('/accounts/check')) {
        const acctId = hdrs['chatgpt-account-id'] || (account === 'C' ? 'acct_c' : account === 'B' ? 'acct_b' : 'acct_a')
        const entry = {
          account_id: acctId,
          id: acctId,
          name: null,
          structure: 'personal',
          plan_type: 'plus',
          is_deactivated: false,
          can_access_with_session: true,
          is_fedramp_compliant_workspace: false,
          workspace_backend_origin: 'https://chatgpt.com'
        }
        payload = JSON.stringify({
          accounts: { [acctId]: { ...entry, account: entry, features: [], entitlement: {} } },
          workspace_backend_origin: 'https://chatgpt.com',
          account_ordering: [acctId]
        })
      } else if (isCodex) {
        payload = JSON.stringify({
          plan_type: 'plus',
          rate_limit: {
            primary_window: {
              used_percent: shouldLimit ? 100 : 5,
              limit_window_seconds: 18000,
              reset_at: usageResetAt,
              reset_after_seconds: Math.max(1, usageResetAt - Math.floor(Date.now() / 1000))
            },
            secondary_window: {
              used_percent: 5,
              limit_window_seconds: 604800,
              reset_at: usageResetAt + 86400,
              reset_after_seconds: 86400
            }
          }
        })
      } else {
        payload = JSON.stringify({
          five_hour: { utilization: shouldLimit ? 100 : 5, resets_at: new Date(usageResetAt * 1000).toISOString() },
          seven_day: { utilization: 5, resets_at: new Date((usageResetAt + 86400) * 1000).toISOString() }
        })
      }
      const httpResp =
        `HTTP/1.1 200 OK\r\n` +
        `Content-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
        `Connection: close\r\n\r\n` +
        payload
      try {
        tlsSock.end(httpResp)
      } catch {}
    }
    const isUsageEndpoint = urlPath.includes('/api/oauth/usage') || urlPath.includes('/wham/usage')
    if (isUsageEndpoint && flags.usageDelayMs > 0 && sawLimit429[provider] && !delayedUsageOnce[provider] && !shouldLimit) {
      delayedUsageOnce[provider] = true
      logEntry({ provider, event: 'usage_delay_start', account, delayMs: flags.usageDelayMs, viaConnect: true })
      setTimeout(sendReply, Math.min(flags.usageDelayMs, 15_000))
      return
    }
    sendReply()
  })
  tlsSock.on('error', () => {
    try {
      clientSocket.destroy()
    } catch {}
  })
})

server.listen(port, '127.0.0.1', () => {
  logEntry({ event: 'listening', port, tlsEnabled: Boolean(tlsCreds) })
})
