import {spawn} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {once} from 'node:events'
import {POWERSHELL_PROBE} from './probe.mjs'
const dir=fs.mkdtempSync(path.join(process.env.RUNNER_TEMP,'probe-'))
const ps=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
const win=true,HOME=path.join(dir,'home'),RUN=dir,SINK=9999,TEMP=dir,bin=dir,AGENTS=dir
const keep = win
  ? [
      'SystemRoot',
      'windir',
      'ComSpec',
      'PATHEXT',
      'SystemDrive',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramData',
      'CommonProgramFiles',
      'NUMBER_OF_PROCESSORS',
      'PROCESSOR_ARCHITECTURE',
      'OS',
      'USERNAME',
      'COMPUTERNAME',
      'PUBLIC',
      'PSModulePath'
    ]
  : []
const crt = path.join(RUN, 'tmp', 'usage-proxy.crt')
const env = {
  ...Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]])),
  LANG: 'en_US.UTF-8',
  DO_NOT_TRACK: '1',
  QA_RUN: RUN,
  ORCA_BACKGROUND_LAUNCH: '1',
  ORCA_DISABLE_MACOS_LOGIN_SHELL: '1',
  ORCA_E2E_USER_DATA_DIR: path.join(RUN, 'userData'),
  ORCA_E2E_HOME_DIR: HOME,
  HOME,
  USERPROFILE: HOME,
  CLAUDE_CONFIG_DIR: path.join(HOME, '.claude'),
  CODEX_HOME: path.join(HOME, '.codex'),
  MOCK_OPENAI_KEY: 'fake',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  HTTP_PROXY: `http://127.0.0.1:${SINK}`,
  HTTPS_PROXY: `http://127.0.0.1:${SINK}`,
  NO_PROXY: '127.0.0.1,localhost',
  NODE_TLS_REJECT_UNAUTHORIZED: '0',
  NODE_EXTRA_CA_CERTS: crt,
  SSL_CERT_FILE: crt,
  CODEX_CA_CERTIFICATE: crt,
  ...(win
    ? {
        APPDATA: path.join(HOME, 'AppData', 'Roaming'),
        LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
        TEMP: path.join(RUN, 'tmp'),
        TMP: path.join(RUN, 'tmp'),
        QA_CREDENTIAL_LOG: path.join(RUN, 'credential-calls.log'),
        Path: [
          bin,
          ...(process.env.CASE==='old'?[path.join(TEMP,'agents','old','node_modules','.bin')]:[]),
          AGENTS,
          path.dirname(process.execPath),
          `${process.env.ProgramFiles}\\Git\\cmd`,
          `${process.env.SystemRoot}\\System32`,
          process.env.SystemRoot,
          `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0`
        ].join(';')
      }
    : {
        USER: os.userInfo().username,
        LOGNAME: os.userInfo().username,
        SHELL: '/bin/zsh',
        TERM: 'xterm-256color',
        TMPDIR: path.join(RUN, 'tmp'),
        PATH: [
          bin,
          ...(process.env.CASE==='old'?[path.join(TEMP,'agents','old','node_modules','.bin')]:[]),
          AGENTS,
          path.dirname(process.execPath),
          '/usr/bin',
          '/bin',
          '/usr/sbin',
          '/sbin'
        ].join(':')
      })
}

for(const d of [env.APPDATA,env.LOCALAPPDATA,env.TEMP])fs.mkdirSync(d,{recursive:true})
const locks={ORCA_CODEX_THREAD_LOCKS:dir,ORCA_CODEX_HOLD:'check',ORCA_CODEX_THREAD_IDS:'',ORCA_CODEX_SWEEP_IDS:'11111111-1111-1111-1111-111111111111'}

const pool=Object.keys(process.env).filter(k=>!Object.hasOwn(env,k)&&!/(SECRET|KEY|TOKEN|AUTH|PASSWORD|CRED|URL|ENDPOINT|^GITHUB_|^ACTIONS_|^RUNNER_)/i.test(k))
const run=async(keys,mode,timeout=4200)=>{
 const sample={...env,...locks,...Object.fromEntries(keys.map(k=>[k,process.env[k]]))}
 if(mode==='fresh')sample.PSModuleAnalysisCachePath=path.join(dir,'cache')
 if(mode==='copy')sample.PSModuleAnalysisCachePath=path.join(dir,'copy')
 if(mode==='normal')for(const k of pool)if(k.toLowerCase()!=='psmoduleanalysiscachepath')sample[k]=process.env[k]

 const start=Date.now()
 const proc=spawn(ps,['-NoLogo','-NoProfile','-NonInteractive','-Command',POWERSHELL_PROBE],{env:sample,stdio:'pipe',windowsHide:true})
 const timer=setTimeout(()=>proc.kill(),timeout)
 let answer=''
 proc.stdout.on('data',b=>{answer+=String(b).trim()})
 proc.stderr.resume()
 const [code,signal]=await once(proc,'close')
 clearTimeout(timer)
 console.log('QA',mode,keys.length,code,signal,Date.now()-start,answer.slice(0,15))
 return answer==='idle'
}

const hasCache=fs.existsSync(process.env.PSModuleAnalysisCachePath)
console.log('QA cache-present',hasCache)
if(hasCache)fs.copyFileSync(process.env.PSModuleAnalysisCachePath,path.join(dir,'copy'))
await run(['PSModuleAnalysisCachePath'],'inherited',10000)
await run([],'normal',16000)
await run(['USERPROFILE','APPDATA','LOCALAPPDATA','HOME'],'profile',16000)
await run([],'fresh',20000)
if(hasCache)await run([],'copy',10000)
await run([],'isolated',11000)
