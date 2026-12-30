import {spawn} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {once} from 'node:events'
import {POWERSHELL_PROBE} from '../../src/main/codex/history/shared-store/codex-thread-lock-probe-scripts.ts'
const dir=fs.mkdtempSync(path.join(process.env.RUNNER_TEMP,'probe-'))
const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
const env={...process.env,ORCA_CODEX_THREAD_LOCKS:dir,ORCA_CODEX_HOLD:'check',ORCA_CODEX_THREAD_IDS:'',ORCA_CODEX_SWEEP_IDS:'11111111-1111-1111-1111-111111111111'}
const file=path.join(dir,'probe.ps1')
fs.writeFileSync(file,POWERSHELL_PROBE)
for(const mode of ['open','end','file','encoded','trivial','open-end','file-hold']){
 const args=mode.startsWith('file')?['-File',file]:mode==='encoded'?['-EncodedCommand',Buffer.from(POWERSHELL_PROBE,'utf16le').toString('base64')]:['-Command',mode==='trivial'?"[Console]::WriteLine('hello')":POWERSHELL_PROBE]
 const start=Date.now()
 const proc=spawn(ps,['-NoLogo','-NoProfile','-NonInteractive',...args],{env:{...env,ORCA_CODEX_HOLD:mode==='file-hold'?'1':'check'},stdio:'pipe',windowsHide:true})
 const timer=setTimeout(()=>proc.kill(),12500)
 proc.stderr.on('data',b=>console.log(mode,'error',String(b).slice(0,140)))
 proc.stdout.on('data',b=>{console.log(mode,'answer',Date.now()-start,String(b).trim()); if(String(b).includes('ready'))proc.stdin.end('done\n')})
 proc.stdin.on('error',()=>{})
 if(mode==='end')proc.stdin.end()
 if(mode==='open-end')setTimeout(()=>proc.stdin.end(),3000).unref()
 const [code,signal]=await once(proc,'close')
 clearTimeout(timer)
 console.log(mode,'exit',code,signal,Date.now()-start)
}
