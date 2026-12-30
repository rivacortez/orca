/* oxlint-disable no-unused-vars, prefer-template, curly, unicorn/prefer-array-flat-map -- throwaway check scripts, never merged */
import fs from 'node:fs'
import {
  RUN,
  run,
  log,
  check,
  control,
  server,
  until,
  waitServer,
  sleep,
  addRepo,
  readUsage,
  settings,
  launch,
  send,
  type,
  idle,
  acctOf,
  active,
  sessions,
  reveal,
  shot,
  ev,
  p,
  tail,
  accounts,
  pane,
  expand,
  text,
  usageMenu,
  back,
  select,
  size,
  noOldName,
  esc,
  rpc,
  paneHandle,
  providerSwitch
} from './lib.mjs'
const F = RUN + '/ids.json',
  save = (x) => fs.writeFileSync(F, JSON.stringify({ ...load(), ...x })),
  load = () => (fs.existsSync(F) ? JSON.parse(fs.readFileSync(F)) : {})
const limit = (prov, ...ids) =>
  control((c) => {
    for (const k of ['A', 'B', 'C']) {
      const a = c[prov].accounts[k]
      a.limited = ids.includes(k)
      a.pct5h = ids.includes(k) ? 100 : 9
      a.resetAtSec = Math.floor(Date.now() / 1000) + 5400
    }
  })
const conts = (from, prov, acct) =>
  server()
    .slice(from)
    .filter((e) => e.event === 'input' && e.provider === prov && e.account === acct && !e.aux)
const ID = {
  claude: { A: 'qa-claude-a', B: 'qa-claude-b', C: 'qa-claude-c' },
  codex: { A: 'fake-acct-a', B: 'fake-acct-b', C: 'fake-acct-c' }
}
const terminalFacts = async (a) => {
  const t = load()[a + 'T']
  const h = await paneHandle(t)
  const l = await rpc('terminal.list', {})
  const row = (l.terminals ?? l.items ?? []).find((x) => x.handle === h)
  log(a,'replaced',t.handle!==h)
  log(
    a,
    'screen',
    (await tail(h))
      .split('\n')
      .filter((x) => x.trim())
      .slice(-14)
  )
}
await run({async probe(){
 await settings({terminalWindowsShell:process.env.CASE==="cmd"?"cmd.exe":"powershell.exe",agentDefaultSurface:'chat',nativeChatProviders:{codex:true,claude:true,antigravity:false}})
 await addRepo()
 await readUsage()
 const t=await launch('codex','terminal','Hello codex terminal')
 save({codexT:t})
 await waitServer(e=>e.event==='input'&&e.provider==='codex'&&e.account==='A'&&e.lastUser.includes('Hello codex terminal'),0,45000,'first turn')
 await sleep(6000)
 await terminalFacts('codex')
 limit('codex','A')
 const m=server().length
 await type(await paneHandle(t),'Terminal one')
 await waitServer(e=>e.status===429&&e.provider==='codex'&&e.lastUser.includes('Terminal one'),m,45000,'limit')
 log('429')
 for(const ms of [2500,13000]){
  await sleep(ms)
  await terminalFacts('codex')
  log('selected',await active('codex'),'B requests',conts(m,'codex','B').length)
  for(const name of fs.readdirSync(RUN,{recursive:true}).filter(n=>/rollout-.*jsonl$/.test(n))){
   const events=fs.readFileSync(RUN+'/'+name,'utf8').trim().split('\n').map(l=>{try{return JSON.parse(l)}catch{return {}}}).filter(e=>e.type==='event_msg')
   log('events',events.slice(-2).map(e=>[e.timestamp,e.payload.type,e.payload.error?.codex_error_info]))
  }
  if(conts(m,'codex','B').length) break
 }
 check('continued',conts(m,'codex','B').length===1)
}})
