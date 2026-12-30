param(
  [Parameter(Mandatory=$true)][string]$BinDir,
  [Parameter(Mandatory=$true)][string]$NodeExe,
  [Parameter(Mandatory=$true)][string]$StandinAgyScript,
  [Parameter(Mandatory=$true)][string]$RealClaudeExe,
  [Parameter(Mandatory=$true)][string]$MockPort,
  [Parameter(Mandatory=$true)][string]$VimExe
)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }

function Escape-Cs([string]$s) {
  return $s.Replace('\', '\\').Replace('"', '\"')
}

$agyCs = @"
using System;
using System.Diagnostics;
using System.Text;

class Program {
  static string Quote(string a) {
    if (a.Length == 0) return "\"\"";
    bool need = false;
    foreach (char c in a) if (c == ' ' || c == '\t' || c == '"') { need = true; break; }
    if (!need) return a;
    var sb = new StringBuilder();
    sb.Append('"');
    int bs = 0;
    foreach (char c in a) {
      if (c == '\\') { bs++; }
      else if (c == '"') { sb.Append('\\', bs * 2 + 1); sb.Append('"'); bs = 0; }
      else { sb.Append('\\', bs); sb.Append(c); bs = 0; }
    }
    sb.Append('\\', bs * 2);
    sb.Append('"');
    return sb.ToString();
  }
  static int Main(string[] args) {
    var sb = new StringBuilder();
    sb.Append(Quote("$(Escape-Cs $StandinAgyScript)"));
    foreach (var a in args) { sb.Append(' '); sb.Append(Quote(a)); }
    var psi = new ProcessStartInfo("$(Escape-Cs $NodeExe)", sb.ToString());
    psi.UseShellExecute = false;
    var p = Process.Start(psi);
    Console.CancelKeyPress += (s, e) => { e.Cancel = true; };
    p.WaitForExit();
    return p.ExitCode;
  }
}
"@

$claudeCs = @"
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

class Program {
  static string Quote(string a) {
    if (a.Length == 0) return "\"\"";
    bool need = false;
    foreach (char c in a) if (c == ' ' || c == '\t' || c == '"') { need = true; break; }
    if (!need) return a;
    var sb = new StringBuilder();
    sb.Append('"');
    int bs = 0;
    foreach (char c in a) {
      if (c == '\\') { bs++; }
      else if (c == '"') { sb.Append('\\', bs * 2 + 1); sb.Append('"'); bs = 0; }
      else { sb.Append('\\', bs); sb.Append(c); bs = 0; }
    }
    sb.Append('\\', bs * 2);
    sb.Append('"');
    return sb.ToString();
  }
  static int Main(string[] args) {
    var sb = new StringBuilder();
    for (int i = 0; i < args.Length; i++) {
      if (i > 0) sb.Append(' ');
      sb.Append(Quote(args[i]));
    }
    var psi = new ProcessStartInfo("$(Escape-Cs $RealClaudeExe)", sb.ToString());
    psi.UseShellExecute = false;
    psi.EnvironmentVariables["ANTHROPIC_BASE_URL"] = "http://127.0.0.1:$MockPort";
    psi.EnvironmentVariables["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1";
    psi.EnvironmentVariables["DISABLE_AUTOUPDATER"] = "1";
    string cfgDir = Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR");
    if (!string.IsNullOrEmpty(cfgDir)) {
      string credPath = Path.Combine(cfgDir, ".credentials.json");
      if (File.Exists(credPath)) {
        string raw = File.ReadAllText(credPath);
        var m = Regex.Match(raw, "\"accessToken\"\\s*:\\s*\"([^\"]+)\"");
        if (m.Success) {
          psi.EnvironmentVariables["CLAUDE_CODE_OAUTH_TOKEN"] = m.Groups[1].Value;
        }
      }
    }
    var p = Process.Start(psi);
    Console.CancelKeyPress += (s, e) => { e.Cancel = true; };
    p.WaitForExit();
    return p.ExitCode;
  }
}
"@

$agyCsPath = Join-Path $BinDir 'agy-wrapper.cs'
$claudeCsPath = Join-Path $BinDir 'claude-wrapper.cs'
Set-Content -Path $agyCsPath -Value $agyCs -Encoding UTF8
Set-Content -Path $claudeCsPath -Value $claudeCs -Encoding UTF8

$agyOut = Join-Path $BinDir 'agy.exe'
$claudeOut = Join-Path $BinDir 'claude.exe'
& $csc /nologo /optimize+ "/out:$agyOut" $agyCsPath
if ($LASTEXITCODE -ne 0) { throw "Failed to compile agy.exe" }
& $csc /nologo /optimize+ "/out:$claudeOut" $claudeCsPath
if ($LASTEXITCODE -ne 0) { throw "Failed to compile claude.exe" }

# Create cmd wrapper for vim (exercises cmd /c editor path on Windows).
$cmdEdit = "@echo off`r`n`"$VimExe`" %*`r`n"
Set-Content -Path (Join-Path $BinDir 'edit-cmd.cmd') -Value $cmdEdit -Encoding ASCII

# Create Win32 Notepad helper targeting only a specific PID's Edit control without focusing desktop.
$notepadCtl = @'
param(
  [Parameter(Mandatory=$true)][int]$Pid,
  [Parameter(Mandatory=$true)][ValidateSet('read','append','save-close')][string]$Action,
  [string]$Text = ''
)
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class NpCtl {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr hWnd, uint msg, IntPtr wParam, StringBuilder lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr hWnd, uint msg, IntPtr wParam, string lParam);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int max);

  public static IntPtr FindTopForPid(uint target) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, lp) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p == target) {
        var sb = new StringBuilder(64);
        GetClassNameW(h, sb, 64);
        if (sb.ToString() == "Notepad") { found = h; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static IntPtr FindEdit(IntPtr top) {
    IntPtr e = FindWindowExW(top, IntPtr.Zero, "Edit", null);
    if (e == IntPtr.Zero) e = FindWindowExW(top, IntPtr.Zero, "RichEditD2DPT", null);
    return e;
  }
  public static string GetText(IntPtr edit) {
    int len = (int)SendMessageW(edit, 0x000E, IntPtr.Zero, IntPtr.Zero);
    var sb = new StringBuilder(len + 2);
    SendMessageW(edit, 0x000D, (IntPtr)(len + 1), sb);
    return sb.ToString();
  }
  public static void SetText(IntPtr edit, string text) {
    SendMessageW(edit, 0x000C, IntPtr.Zero, text);
  }
  public static void SaveAndClose(IntPtr top) {
    // Classic Notepad File -> Save command ID = 3; WM_CLOSE = 0x0010.
    SendMessageW(top, 0x0111, (IntPtr)3, IntPtr.Zero);
    System.Threading.Thread.Sleep(250);
    PostMessageW(top, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }
}
"@
$top = [NpCtl]::FindTopForPid([uint32]$Pid)
if ($top -eq [IntPtr]::Zero) { throw "Notepad window not found for pid $Pid" }
$edit = [NpCtl]::FindEdit($top)
if ($edit -eq [IntPtr]::Zero) { throw "Notepad edit control not found for pid $Pid" }
if ($Action -eq 'read') {
  [Console]::Out.Write([NpCtl]::GetText($edit))
} elseif ($Action -eq 'append') {
  $cur = [NpCtl]::GetText($edit)
  [NpCtl]::SetText($edit, $cur + $Text)
  [Console]::Out.Write([NpCtl]::GetText($edit))
} elseif ($Action -eq 'save-close') {
  [NpCtl]::SaveAndClose($top)
  Write-Output 'SAVED_CLOSED'
}
'@
Set-Content -Path (Join-Path $BinDir 'notepad-ctl.ps1') -Value $notepadCtl -Encoding UTF8
Write-Output "Built Windows wrappers in $BinDir"
