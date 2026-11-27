#Requires -Version 2.0
<#
.SYNOPSIS
    WNR Audit Security Probe — Instalador
    Winner Tecnologia / WTI Corp

.DESCRIPTION
    Instala o agente de segurança WNR Audit como tarefa agendada (SYSTEM).
    Requer execução como Administrador.

.PARAMETER Token
    Token de autenticação do probe (obtido no painel WNR Audit).
    Obrigatório para registrar este agente no servidor.

.PARAMETER Uninstall
    Remove o probe e todas as tarefas agendadas associadas.

.EXAMPLE
    .\Instalar_WNRAudit_Probe.ps1 -Token "cole-seu-token-aqui"

.EXAMPLE
    .\Instalar_WNRAudit_Probe.ps1 -Uninstall
#>

param(
    [string]$Token,
    [switch]$Uninstall
)

$API_URL       = "https://wnrtecnologia.com.br/wnraudit/api"
$INSTALL_DIR   = "C:\Program Files\WNRAudit-Probe"
$AGENT_SCRIPT  = Join-Path $INSTALL_DIR "probe_agent.ps1"
$LOG_FILE      = Join-Path $INSTALL_DIR "probe_agent.log"
$TASK_AGENT    = "WNRAuditProbeAgent"
$TASK_WATCHDOG = "WNRAuditProbeWatchdog"
$WATCHDOG_SCRIPT = Join-Path $INSTALL_DIR "probe_watchdog.ps1"

# ─── Privilege check ─────────────────────────────────────────────────────────
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "[ERRO] Execute este script como Administrador." -ForegroundColor Red
    exit 1
}

function Write-Log {
    param([string]$Msg, [string]$Level = "INFO")
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $line = "[$ts][$Level] $Msg"
    Add-Content -Path $LOG_FILE -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
    Write-Host $line
}

# ─── Uninstall ────────────────────────────────────────────────────────────────
if ($Uninstall) {
    Write-Host "Removendo WNR Audit Security Probe..." -ForegroundColor Cyan
    schtasks /Delete /TN $TASK_AGENT    /F 2>$null | Out-Null
    schtasks /Delete /TN $TASK_WATCHDOG /F 2>$null | Out-Null
    if (Test-Path $INSTALL_DIR) { Remove-Item $INSTALL_DIR -Recurse -Force }
    Write-Host "Probe removido com sucesso." -ForegroundColor Green
    exit 0
}

# ─── Token validation ─────────────────────────────────────────────────────────
if ([string]::IsNullOrWhiteSpace($Token)) {
    Write-Host ""
    Write-Host "[ERRO] Token nao informado." -ForegroundColor Red
    Write-Host ""
    Write-Host "Uso:" -ForegroundColor Yellow
    Write-Host "  .\Instalar_WNRAudit_Probe.ps1 -Token `"cole-seu-token-aqui`"" -ForegroundColor Gray
    Write-Host ""
    Write-Host "Obtenha o token em: https://wnrtecnologia.com.br/wnraudit/app/probes" -ForegroundColor Gray
    exit 1
}

if ($Token.Length -lt 32) {
    Write-Host "[ERRO] Token invalido (muito curto). Verifique o token no painel WNR Audit." -ForegroundColor Red
    exit 1
}

# ─── Install ──────────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "=== WNR Audit Security Probe ===" -ForegroundColor Cyan
Write-Host "API     : $API_URL"
Write-Host "Destino : $INSTALL_DIR"
Write-Host ""

if (-not (Test-Path $INSTALL_DIR)) { New-Item -ItemType Directory -Path $INSTALL_DIR -Force | Out-Null }

# Protect directory: SYSTEM + Admins full, Users read-only
$acl = Get-Acl $INSTALL_DIR
$acl.SetAccessRuleProtection($true, $false)
$rule1 = New-Object System.Security.AccessControl.FileSystemAccessRule("SYSTEM","FullControl","Allow")
$rule2 = New-Object System.Security.AccessControl.FileSystemAccessRule("Administrators","FullControl","Allow")
$rule3 = New-Object System.Security.AccessControl.FileSystemAccessRule("Users","ReadAndExecute","Allow")
$acl.SetAccessRule($rule1); $acl.SetAccessRule($rule2); $acl.SetAccessRule($rule3)
Set-Acl -Path $INSTALL_DIR -AclObject $acl -ErrorAction SilentlyContinue

# Store token encrypted with DPAPI (LocalMachine scope — only decryptable on this machine)
Add-Type -AssemblyName System.Security
$tokenBytes = [System.Text.Encoding]::UTF8.GetBytes($Token)
$encrypted  = [System.Security.Cryptography.ProtectedData]::Protect(
    $tokenBytes, $null,
    [System.Security.Cryptography.DataProtectionScope]::LocalMachine
)
$secureDir = Join-Path $INSTALL_DIR "secure"
if (-not (Test-Path $secureDir)) { New-Item -ItemType Directory -Path $secureDir -Force | Out-Null }
[System.IO.File]::WriteAllBytes((Join-Path $secureDir "probe_token.dat"), $encrypted)

# ─── Agent script ─────────────────────────────────────────────────────────────
$agentCode = @"
#Requires -Version 2.0
# WNR Audit Security Probe — Agent
Add-Type -AssemblyName System.Security

`$API_URL     = "$API_URL"
`$INSTALL_DIR = "$INSTALL_DIR"
`$LOG_FILE    = "$LOG_FILE"
`$HEARTBEAT   = Join-Path `$INSTALL_DIR "health\heartbeat.json"
`$SECURE_DIR  = Join-Path `$INSTALL_DIR "secure"
`$VERSION     = "1.0"
`$CHECKIN_INTERVAL = 60
`$RECYCLE_HOURS    = 8

function Write-Log {
    param([string]`$Msg, [string]`$Level = "INFO")
    `$ts   = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    `$line = "[`$ts][`$Level] `$Msg"
    Add-Content -Path `$LOG_FILE -Value `$line -Encoding UTF8 -ErrorAction SilentlyContinue
}

function Write-Heartbeat {
    `$dir = Split-Path `$HEARTBEAT
    if (-not (Test-Path `$dir)) { New-Item -ItemType Directory -Path `$dir -Force | Out-Null }
    @{ ts = (Get-Date -Format "o"); pid = `$PID } | ConvertTo-Json | Set-Content -Path `$HEARTBEAT -Encoding UTF8
}

function Get-ProbeToken {
    `$dat = Join-Path `$SECURE_DIR "probe_token.dat"
    `$encrypted = [System.IO.File]::ReadAllBytes(`$dat)
    `$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
        `$encrypted, `$null,
        [System.Security.Cryptography.DataProtectionScope]::LocalMachine
    )
    return [System.Text.Encoding]::UTF8.GetString(`$bytes)
}

function Get-LocalIP {
    try {
        `$adapters = Get-WmiObject Win32_NetworkAdapterConfiguration -Filter "IPEnabled=True" -ErrorAction Stop
        foreach (`$a in `$adapters) {
            foreach (`$ip in `$a.IPAddress) {
                if (`$ip -match "^\d+\.\d+\.\d+\.\d+$" -and `$ip -notmatch "^127\.") { return `$ip }
            }
        }
    } catch {}
    return "unknown"
}

function Get-MachineId {
    `$idFile = Join-Path `$INSTALL_DIR "probe_machine_id"
    if (Test-Path `$idFile) { return (Get-Content `$idFile -Raw).Trim() }
    `$id = [System.Guid]::NewGuid().ToString()
    Set-Content -Path `$idFile -Value `$id -Encoding UTF8
    return `$id
}

function Invoke-Api {
    param([string]`$Method, [string]`$Path, [hashtable]`$Body = @{})
    try {
        `$token   = Get-ProbeToken
        `$url     = "`$API_URL`$Path"
        `$json    = `$Body | ConvertTo-Json -Depth 10
        `$bytes   = [System.Text.Encoding]::UTF8.GetBytes(`$json)
        `$req     = [System.Net.HttpWebRequest]::Create(`$url)
        `$req.Method        = `$Method
        `$req.ContentType   = "application/json"
        `$req.ContentLength = `$bytes.Length
        `$req.Timeout       = 30000
        `$req.UserAgent     = "WNRAudit-Probe/`$VERSION"
        `$req.Headers.Add("Authorization", "Bearer `$token")
        [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
        `$stream = `$req.GetRequestStream()
        `$stream.Write(`$bytes, 0, `$bytes.Length)
        `$stream.Close()
        `$resp   = `$req.GetResponse()
        `$reader = New-Object System.IO.StreamReader(`$resp.GetResponseStream())
        `$result = `$reader.ReadToEnd()
        `$reader.Close(); `$resp.Close()
        return `$result | ConvertFrom-Json
    } catch {
        Write-Log "Invoke-Api `$Method `$Path failed: `$_" "WARN"
        return `$null
    }
}

function Test-TcpPort {
    param([string]`$Target, [int]`$Port, [int]`$TimeoutMs = 2000)
    try {
        `$tcp = New-Object System.Net.Sockets.TcpClient
        `$ar  = `$tcp.BeginConnect(`$Target, `$Port, `$null, `$null)
        `$ok  = `$ar.AsyncWaitHandle.WaitOne(`$TimeoutMs, `$false)
        if (`$ok -and `$tcp.Connected) { `$tcp.EndConnect(`$ar); `$tcp.Close(); return `$true }
        `$tcp.Close()
    } catch {}
    return `$false
}

function Get-Banner {
    param([string]`$Target, [int]`$Port, [int]`$TimeoutMs = 3000)
    try {
        `$tcp    = New-Object System.Net.Sockets.TcpClient
        `$ar     = `$tcp.BeginConnect(`$Target, `$Port, `$null, `$null)
        if (-not `$ar.AsyncWaitHandle.WaitOne(`$TimeoutMs, `$false)) { `$tcp.Close(); return `$null }
        `$stream = `$tcp.GetStream()
        `$stream.ReadTimeout = `$TimeoutMs
        `$buf  = New-Object byte[] 512
        `$read = `$stream.Read(`$buf, 0, 512)
        `$tcp.Close()
        return [System.Text.Encoding]::ASCII.GetString(`$buf, 0, `$read).Trim()
    } catch { return `$null }
}

function Get-HttpHeaders {
    param([string]`$Url, [int]`$TimeoutMs = 5000)
    try {
        `$req = [System.Net.HttpWebRequest]::Create(`$Url)
        `$req.Timeout = `$TimeoutMs
        `$req.AllowAutoRedirect = `$false
        `$req.UserAgent = "WNRAudit-Probe/`$VERSION"
        [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.SecurityProtocolType]::Tls12
        `$resp = `$req.GetResponse()
        `$h = @{}
        foreach (`$k in `$resp.Headers.AllKeys) { `$h[`$k] = `$resp.Headers[`$k] }
        `$h["__StatusCode"] = [int]`$resp.StatusCode
        `$resp.Close()
        return `$h
    } catch [System.Net.WebException] {
        if (`$_.Exception.Response) {
            `$h = @{}
            foreach (`$k in `$_.Exception.Response.Headers.AllKeys) { `$h[`$k] = `$_.Exception.Response.Headers[`$k] }
            `$h["__StatusCode"] = [int]`$_.Exception.Response.StatusCode
            `$_.Exception.Response.Close()
            return `$h
        }
        return @{}
    } catch { return @{} }
}

function Invoke-ProbeNetworkScan {
    param([string]`$TargetIp, [string]`$DeviceType)
    `$findings = @(); `$totalChecks = 0; `$passedChecks = 0

    `$PORTS_TO_SCAN = @(21,22,23,25,53,80,110,111,135,139,143,161,389,443,445,512,513,514,1433,1521,2049,3306,3389,4444,5432,5900,5985,5986,6379,8080,8443,8888,9200,27017)
    `$openPorts = @()
    foreach (`$port in `$PORTS_TO_SCAN) {
        if (Test-TcpPort -Target `$TargetIp -Port `$port -TimeoutMs 1500) { `$openPorts += `$port }
    }

    `$totalChecks++
    if (`$openPorts -contains 23) {
        `$findings += @{ controlId="NET.1.1"; title="Telnet exposto (porta 23)"; category="Protocolos Inseguros"; severity="critical"; description="Telnet ativo em `${TargetIp}:23. Credenciais em texto claro."; rationale="Telnet depreciado desde 1995. Interceptacao trivial via Wireshark."; remediation="Desabilite Telnet. Use SSH. No Windows: Services.msc. No Linux: systemctl disable telnetd."; references=@("NIST SP 800-115","CIS Benchmark"); affectedResource="`${TargetIp}:23"; evidence=@{port=23;open=`$true} }
    } else { `$passedChecks++ }

    `$totalChecks++
    if (`$openPorts -contains 22) {
        `$banner = Get-Banner -Target `$TargetIp -Port 22 -TimeoutMs 3000
        if (`$banner -and `$banner -match "SSH-1\.") {
            `$findings += @{ controlId="NET.1.2"; title="SSHv1 detectado"; category="Protocolos Inseguros"; severity="critical"; description="SSH em `${TargetIp}:22 suporta SSHv1 com vulnerabilidades criticas."; rationale="SSHv1 tem falhas no protocolo de autenticacao. Depreciado em 2006 (RFC 4253)."; remediation="Edite /etc/ssh/sshd_config: Protocol 2. Reinicie SSH."; references=@("CVE-2001-0361","RFC 4253"); affectedResource="`${TargetIp}:22"; evidence=@{port=22;banner=`$banner} }
        } else { `$passedChecks++ }
    } else { `$passedChecks++ }

    `$totalChecks++
    if (`$openPorts -contains 3389) {
        `$nlaMissing = `$false
        try {
            `$tcp = New-Object System.Net.Sockets.TcpClient(`$TargetIp, 3389)
            `$stream = `$tcp.GetStream()
            `$rdpNego = [byte[]](0x03,0x00,0x00,0x13,0x0E,0xE0,0x00,0x00,0x00,0x00,0x00,0x01,0x00,0x08,0x00,0x03,0x00,0x00,0x00)
            `$stream.Write(`$rdpNego, 0, `$rdpNego.Length)
            `$stream.ReadTimeout = 3000
            `$buf = New-Object byte[] 64
            `$read = `$stream.Read(`$buf, 0, 64)
            if (`$read -gt 15 -and `$buf[15] -ne 0x03) { `$nlaMissing = `$true }
            `$tcp.Close()
        } catch { `$nlaMissing = `$false }
        if (`$nlaMissing) {
            `$findings += @{ controlId="NET.1.3"; title="RDP sem NLA"; category="Exposicao de Acesso Remoto"; severity="high"; description="RDP em `${TargetIp}:3389 sem autenticacao NLA."; rationale="Sem NLA, BlueKeep (CVE-2019-0708) opera pre-autenticacao."; remediation="Ative NLA: Painel de Controle > Sistema > Configuracoes remotas."; references=@("CVE-2019-0708","CIS Windows Server Benchmark"); affectedResource="`${TargetIp}:3389"; evidence=@{port=3389;nlaDetected=`$false} }
        } else {
            `$findings += @{ controlId="NET.1.3b"; title="RDP exposto na rede"; category="Exposicao de Acesso Remoto"; severity="medium"; description="RDP em `${TargetIp}:3389 acessivel. Alvo de brute force."; rationale="RDP exposto sem VPN aumenta superficie de ataque."; remediation="Restrinja via firewall ou exija VPN."; references=@("CISA Advisory AA21-131A"); affectedResource="`${TargetIp}:3389"; evidence=@{port=3389;nlaDetected=`$true} }
        }
    } else { `$passedChecks++ }

    `$totalChecks++
    if (`$openPorts -contains 445) {
        `$findings += @{ controlId="NET.1.4"; title="SMB exposto (porta 445)"; category="Exposicao de Servicos"; severity="high"; description="SMB 445 aberta em `$TargetIp. Vetor de propagacao de ransomware."; rationale="WannaCry, NotPetya, EternalBlue exploraram SMB. CISA recomenda bloquear."; remediation="Bloqueie 445 no firewall. Desabilite SMBv1: Set-SmbServerConfiguration -EnableSMB1Protocol `$false."; references=@("CVE-2017-0143","MS17-010","CISA Alert AA20-049A"); affectedResource="`${TargetIp}:445"; evidence=@{port=445;open=`$true} }
    } else { `$passedChecks++ }

    `$totalChecks++
    if (`$openPorts -contains 21) {
        `$banner = Get-Banner -Target `$TargetIp -Port 21 -TimeoutMs 3000
        `$anonCheck = `$false
        try {
            `$req = [System.Net.FtpWebRequest]::Create("ftp://`$TargetIp/")
            `$req.Method = [System.Net.WebRequestMethods+Ftp]::ListDirectory
            `$req.Credentials = New-Object System.Net.NetworkCredential("anonymous","probe@wnr.test")
            `$req.Timeout = 5000
            `$resp = `$req.GetResponse(); `$resp.Close(); `$anonCheck = `$true
        } catch {}
        if (`$anonCheck) {
            `$findings += @{ controlId="NET.1.5"; title="FTP anonimo habilitado"; category="Controle de Acesso"; severity="critical"; description="FTP em `${TargetIp}:21 aceita login anonimo."; rationale="FTP anonimo e vetor classico de exfiltracao e upload de malware."; remediation="Desabilite FTP anonimo. Use SFTP ou FTPS."; references=@("CIS Benchmark","OWASP OTG-CONFIG-007"); affectedResource="`${TargetIp}:21"; evidence=@{port=21;anonymousLogin=`$true;banner=`$banner} }
        } else {
            `$findings += @{ controlId="NET.1.5b"; title="FTP cleartext em operacao"; category="Protocolos Inseguros"; severity="medium"; description="FTP em `${TargetIp}:21 sem criptografia."; rationale="FTP transmite credenciais em texto claro. Sniffing trivial."; remediation="Substitua por SFTP ou FTPS."; references=@("RFC 4217","CIS Benchmark"); affectedResource="`${TargetIp}:21"; evidence=@{port=21;banner=`$banner} }
        }
    } else { `$passedChecks++ }

    `$totalChecks++
    if (`$openPorts -contains 161) {
        `$findings += @{ controlId="NET.1.6"; title="SNMP exposto (161/UDP)"; category="Exposicao de Servicos"; severity="high"; description="SNMP respondendo em `${TargetIp}:161. Community strings padrao possivelmente ativas."; rationale="SNMPv1/v2c sem autenticacao criptografica. Community strings interceptaveis."; remediation="Mude community strings. Migre para SNMPv3 com SHA+AES. Restrinja por ACL."; references=@("CIS Benchmark — SNMP","NIST SP 800-115"); affectedResource="`${TargetIp}:161"; evidence=@{port=161;open=`$true} }
    } else { `$passedChecks++ }

    `$totalChecks++
    `$httpPorts = @(80,8080,8888) | Where-Object { `$openPorts -contains `$_ }
    if (`$httpPorts.Count -gt 0) {
        foreach (`$hp in `$httpPorts) {
            `$headers = Get-HttpHeaders -Url "http://`${TargetIp}:`$hp" -TimeoutMs 5000
            if (-not `$headers.ContainsKey("Strict-Transport-Security")) {
                `$findings += @{ controlId="NET.2.1"; title="HTTP sem HSTS em porta `$hp"; category="Criptografia em Transito"; severity="medium"; description="HTTP em `${TargetIp}:`$hp sem redirecionamento HTTPS ou HSTS."; rationale="Sem HTTPS, credenciais ficam expostas a MITM."; remediation="Configure redirect 301 para HTTPS e header Strict-Transport-Security."; references=@("OWASP TLS Cheat Sheet","RFC 6797"); affectedResource="http://`${TargetIp}:`$hp"; evidence=@{port=`$hp;hsts=`$false} }
            } else { `$passedChecks++ }
        }
    } else { `$passedChecks++ }

    `$totalChecks++
    `$httpsPorts = @(443,8443) | Where-Object { `$openPorts -contains `$_ }
    if (`$httpsPorts.Count -gt 0) {
        foreach (`$sp in `$httpsPorts) {
            `$headers = Get-HttpHeaders -Url "https://`${TargetIp}:`$sp" -TimeoutMs 5000
            `$missing = @()
            if (-not `$headers.ContainsKey("X-Frame-Options")) { `$missing += "X-Frame-Options" }
            if (-not `$headers.ContainsKey("X-Content-Type-Options")) { `$missing += "X-Content-Type-Options" }
            if (-not `$headers.ContainsKey("Content-Security-Policy")) { `$missing += "Content-Security-Policy" }
            if (-not `$headers.ContainsKey("Strict-Transport-Security")) { `$missing += "HSTS" }
            if (`$missing.Count -gt 0) {
                `$findings += @{ controlId="NET.2.2"; title="Headers de seguranca ausentes"; category="Seguranca de Aplicacao"; severity="medium"; description="HTTPS em `${TargetIp}:`$sp sem headers: `$(`$missing -join ', ')."; rationale="Headers de seguranca sao defesa em profundidade recomendada pelo OWASP e ISO 27001 A.14.1."; remediation="Adicione X-Frame-Options, X-Content-Type-Options, CSP, HSTS ao servidor web."; references=@("OWASP Secure Headers Project","CIS Apache/Nginx Benchmark"); affectedResource="https://`${TargetIp}:`$sp"; evidence=@{port=`$sp;missingHeaders=`$missing} }
            } else { `$passedChecks++ }
        }
    } else { `$passedChecks++ }

    `$totalChecks++
    `$dbPorts = @(@{Port=3306;Name="MySQL"},@{Port=5432;Name="PostgreSQL"},@{Port=1433;Name="SQL Server"},@{Port=27017;Name="MongoDB"},@{Port=6379;Name="Redis"},@{Port=9200;Name="Elasticsearch"},@{Port=1521;Name="Oracle DB"})
    `$exposedDbs = `$dbPorts | Where-Object { `$openPorts -contains `$_.Port }
    if (`$exposedDbs.Count -gt 0) {
        foreach (`$db in `$exposedDbs) {
            `$findings += @{ controlId="NET.1.7"; title="`$(`$db.Name) exposto (porta `$(`$db.Port))"; category="Exposicao de Dados"; severity="critical"; description="Banco `$(`$db.Name) acessivel em `${TargetIp}:`$(`$db.Port)."; rationale="Bancos expostos sao alvo primario de exfiltracao e credenciais padrao."; remediation="Bloqueie acesso direto via firewall. Permita apenas aplicacao e DBA com IP fixo."; references=@("OWASP A05:2021","CIS Database Benchmark"); affectedResource="`${TargetIp}:`$(`$db.Port)"; evidence=@{port=`$db.Port;service=`$db.Name} }
        }
    } else { `$passedChecks++ }

    `$totalChecks++
    if (`$openPorts -contains 5900) {
        `$findings += @{ controlId="NET.1.8"; title="VNC exposto (porta 5900)"; category="Exposicao de Acesso Remoto"; severity="high"; description="VNC ativo em `${TargetIp}:5900 sem criptografia nativa."; rationale="VNC transmite sessao grafica em texto claro. Brute force automatizado via Hydra."; remediation="Desabilite VNC ou use VNC over SSH tunnel com senha forte."; references=@("CVE-2019-15681","NIST SP 800-115"); affectedResource="`${TargetIp}:5900"; evidence=@{port=5900;open=`$true} }
    } else { `$passedChecks++ }

    `$totalChecks++
    `$rPorts = @(512,513,514) | Where-Object { `$openPorts -contains `$_ }
    if (`$rPorts.Count -gt 0) {
        `$findings += @{ controlId="NET.1.9"; title="R-services expostos (rsh/rexec/rlogin)"; category="Protocolos Inseguros"; severity="critical"; description="R-services legados em `$TargetIp (portas: `$(`$rPorts -join ', '))."; rationale="R-services sem autenticacao nem criptografia. CISA recomenda remocao imediata."; remediation="Remova xinetd/inetd entries para rsh, rexec, rlogin."; references=@("CISA Advisory","CIS Benchmark 2.2.17"); affectedResource="`$TargetIp (portas `$(`$rPorts -join ', '))"; evidence=@{ports=`$rPorts} }
    } else { `$passedChecks++ }

    `$totalChecks++
    if (`$openPorts -contains 389) {
        `$findings += @{ controlId="NET.1.10"; title="LDAP exposto (porta 389 sem TLS)"; category="Exposicao de Servicos"; severity="medium"; description="LDAP em `${TargetIp}:389 sem criptografia. Risco de enumeracao AD."; rationale="LDAP sem TLS transmite credenciais em texto claro e permite enumeracao de usuarios."; remediation="Configure LDAPS (636) com TLS. Desabilite bind anonimo. Bloqueie 389 externamente."; references=@("CIS AD Benchmark","MS KB2540068"); affectedResource="`${TargetIp}:389"; evidence=@{port=389;open=`$true} }
    } else { `$passedChecks++ }

    `$totalChecks++
    `$winrmPorts = @(5985,5986) | Where-Object { `$openPorts -contains `$_ }
    if (`$winrmPorts.Count -gt 0) {
        `$findings += @{ controlId="NET.1.11"; title="WinRM exposto (PowerShell Remoting)"; category="Exposicao de Acesso Remoto"; severity="high"; description="WinRM ativo em `$TargetIp (portas: `$(`$winrmPorts -join ', ')). Explorado em movimentacao lateral APT."; rationale="WinRM e vetor de movimentacao lateral. Deve ser restrito por IP e protocolo."; remediation="Restrinja WinRM a IPs admin. Exija HTTPS (5986). Desabilite auth basica."; references=@("MITRE ATT&CK T1021.006","CIS Windows Server Benchmark"); affectedResource="`$TargetIp (portas `$(`$winrmPorts -join ', '))"; evidence=@{ports=`$winrmPorts} }
    } else { `$passedChecks++ }

    `$totalChecks++
    if (`$openPorts -contains 2049) {
        `$findings += @{ controlId="NET.1.12"; title="NFS exposto (porta 2049)"; category="Exposicao de Dados"; severity="high"; description="NFS detectado em `${TargetIp}:2049. Exports mal configurados montaveis por qualquer host."; rationale="NFSv2/v3 sem autenticacao robusta. Wildcards em /etc/exports comprometem filesystem."; remediation="Revise /etc/exports. Use NFSv4 com Kerberos. Bloqueie 2049 no firewall perimetral."; references=@("CIS Linux Benchmark","NIST SP 800-115"); affectedResource="`${TargetIp}:2049"; evidence=@{port=2049;open=`$true} }
    } else { `$passedChecks++ }

    `$totalChecks++
    if (`$openPorts.Count -gt 10) {
        `$findings += @{ controlId="NET.2.3"; title="Numero elevado de portas abertas (`$(`$openPorts.Count))"; category="Reducao de Superficie de Ataque"; severity="medium"; description="`$TargetIp possui `$(`$openPorts.Count) portas TCP abertas: `$(`$openPorts -join ', ')."; rationale="Minimo privilegio de rede: apenas servicos necessarios devem estar acessiveis. ISO 27001 A.13.1.1."; remediation="Desative servicos nao utilizados. Configure firewall local para bloquear portas desnecessarias."; references=@("ISO 27001 A.13.1.1","NIST SP 800-115"); affectedResource="`$TargetIp (`$(`$openPorts.Count) portas)"; evidence=@{openPorts=`$openPorts;count=`$openPorts.Count} }
    } else { `$passedChecks++ }

    return @{ findings=`$findings; totalChecks=`$totalChecks; passedChecks=`$passedChecks; openPorts=`$openPorts }
}

# ─── Main loop ────────────────────────────────────────────────────────────────
Write-Log "WNR Audit Security Probe v`$VERSION iniciado (PID: `$PID)"
`$startTime = Get-Date

while (`$true) {
    Write-Heartbeat
    if ((Get-Date) -gt `$startTime.AddHours(`$RECYCLE_HOURS)) {
        Write-Log "Reciclagem programada — reiniciando agente"
        exit 0
    }
    try {
        `$checkinBody = @{
            hostname       = `$env:COMPUTERNAME
            ipAddress      = Get-LocalIP
            os             = (Get-WmiObject Win32_OperatingSystem -ErrorAction SilentlyContinue).Caption
            agentVersion   = `$VERSION
            probeMachineId = Get-MachineId
        }
        `$resp = Invoke-Api -Method "POST" -Path "/probe/checkin" -Body `$checkinBody
        if (`$resp -and `$resp.pendingJobs -and `$resp.pendingJobs.Count -gt 0) {
            foreach (`$job in `$resp.pendingJobs) {
                Write-Log "Executando scan job `$(`$job.jobId) -> `$(`$job.targetIp) [`$(`$job.deviceType)]"
                `$result = Invoke-ProbeNetworkScan -TargetIp `$job.targetIp -DeviceType `$job.deviceType
                Write-Log "Scan concluido: `$(`$result.findings.Count) achados, portas: `$(`$result.openPorts -join ',')"
                `$resultBody = @{ status="completed"; findings=`$result.findings; totalChecks=`$result.totalChecks; passedChecks=`$result.passedChecks }
                Invoke-Api -Method "POST" -Path "/probe/results/`$(`$job.jobId)" -Body `$resultBody
            }
        }
    } catch { Write-Log "Erro no loop principal: `$_" "ERROR" }
    Start-Sleep -Seconds `$CHECKIN_INTERVAL
}
"@

Set-Content -Path $AGENT_SCRIPT -Value $agentCode -Encoding UTF8

# ─── Watchdog script ──────────────────────────────────────────────────────────
$watchdogCode = @"
# WNR Audit Probe Watchdog
`$HEARTBEAT = "$INSTALL_DIR\health\heartbeat.json"
`$LOG_FILE  = "$LOG_FILE"
`$TASK_NAME = "$TASK_AGENT"
`$MAX_AGE   = 4

function Write-Log { param([string]`$Msg); `$ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"; Add-Content -Path `$LOG_FILE -Value "[`$ts][WATCHDOG] `$Msg" -Encoding UTF8 -ErrorAction SilentlyContinue }

if (-not (Test-Path `$HEARTBEAT)) { Write-Log "Heartbeat ausente — iniciando agente"; Start-ScheduledTask -TaskName `$TASK_NAME -ErrorAction SilentlyContinue; exit 0 }

`$hb  = Get-Content `$HEARTBEAT -Raw | ConvertFrom-Json -ErrorAction SilentlyContinue
`$age = (Get-Date) - [datetime]`$hb.ts
if (`$age.TotalMinutes -gt `$MAX_AGE) {
    Write-Log "Heartbeat com `$([int]`$age.TotalMinutes)min de atraso — reiniciando"
    Stop-Process -Id `$hb.pid -Force -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName `$TASK_NAME -ErrorAction SilentlyContinue
}
"@

Set-Content -Path $WATCHDOG_SCRIPT -Value $watchdogCode -Encoding UTF8

# ─── Scheduled tasks ──────────────────────────────────────────────────────────
$psExe        = "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
$agentArgs    = "-ExecutionPolicy Bypass -NonInteractive -WindowStyle Hidden -File `"$AGENT_SCRIPT`""
$watchdogArgs = "-ExecutionPolicy Bypass -NonInteractive -WindowStyle Hidden -File `"$WATCHDOG_SCRIPT`""

schtasks /Create /TN $TASK_AGENT    /TR "$psExe $agentArgs"    /SC ONSTART /RU SYSTEM /RL HIGHEST /F 2>&1 | Out-Null
schtasks /Create /TN $TASK_WATCHDOG /TR "$psExe $watchdogArgs" /SC MINUTE /MO 5 /RU SYSTEM /RL HIGHEST /F 2>&1 | Out-Null

Start-ScheduledTask -TaskName $TASK_AGENT -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Probe instalado com sucesso!" -ForegroundColor Green
Write-Host "Diretorio : $INSTALL_DIR"
Write-Host "Tarefa    : $TASK_AGENT (SYSTEM)"
Write-Host "Log       : $LOG_FILE"
Write-Host ""
Write-Host "O agente iniciou e fara checkin em https://wnrtecnologia.com.br/wnraudit/app/probes" -ForegroundColor Cyan

# SIG # Begin signature block
# MIIdrwYJKoZIhvcNAQcCoIIdoDCCHZwCAQExDzANBglghkgBZQMEAgEFADB5Bgor
# BgEEAYI3AgEEoGswaTA0BgorBgEEAYI3AgEeMCYCAwEAAAQQH8w7YFlLCE63JNLG
# KX7zUQIBAAIBAAIBAAIBAAIBADAxMA0GCWCGSAFlAwQCAQUABCC5aD2JosoQkraV
# z2Ov2ajZz2H499TjwsHbxm4j9WaLw6CCF2gwggQqMIICkqADAgECAhBz5g8PdNx1
# ukWTcGHAOULUMA0GCSqGSIb3DQEBCwUAMC0xKzApBgNVBAMMIldpbm5lciBUZWNu
# b2xvZ2lhIFJNTSBDb2RlIFNpZ25pbmcwHhcNMjYwNzA3MjI0MDM5WhcNMzEwNzA3
# MjI1MDM5WjAtMSswKQYDVQQDDCJXaW5uZXIgVGVjbm9sb2dpYSBSTU0gQ29kZSBT
# aWduaW5nMIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEApgjU2orRLrT+
# DNdhb7UCoObUhbIhLCaBOJI3pTKD675CVnTtldA5kO15Dfgr8BS6i9SseEjDP444
# NFuVZe/2uhE6ejlIAOmBDyQ+qDpDf1ulvsXH/ebNATcE/KzLg9/+FYqjodmq6YXB
# A/cxqb+wCQofZP1p/SYkfnXODTCy8Db9fJsZxZY7VhurAc7s1XbWcIR5Gn23TMhv
# qUiIpIPd8KT7/3n5WjFDz0G/B6FpdxW23rb9DzKnslFjfF236fJfKDgi3V5Wsmv2
# SP2i8gu7l8YGDcTRjx8RokQXn10N5qfD9eFsIDfZ1VIp+kUYIpQ50snSxN9qy3Vh
# ItuLsRtJGqKYx+ya00VEvHLqFJBtkY6JR5UPjAcBlCrXlfRDCS1b7r79pCYaWiIT
# lKZ+OTFfzbB9aOML7duphGPAZYAhcAeBllt4nMB4Ylxc7VGBMEHDAu5rIAd9DkhA
# kI9wv7+nvHng0yOVZsnK3LCpICurlL1PDRJRR/MK2WHitsPnL2phAgMBAAGjRjBE
# MA4GA1UdDwEB/wQEAwIHgDATBgNVHSUEDDAKBggrBgEFBQcDAzAdBgNVHQ4EFgQU
# ju7FKy0SNkNIB458eOXu1zrpz2owDQYJKoZIhvcNAQELBQADggGBAIQn3Ran7T0Q
# xDhAf+sre5GM0wMg2ByNdwMlYzvr97pxfGrGk0ss2Y61MQxunfhIF1fjwysM2f/e
# oK/OdpH4AFUP/Ior9vWbpCpcO0clPjdjrgcJOqzjq5zrbnXPezDtAuQsOkl3Dy18
# WU4pV0SG0UvhT3zctGk4wmtwGzyjMl7f+gftMolu+agXKd32YWCSMl1IJroXphay
# N+Fo74sIHTLW3HsJ7bOjQ3M6swACQXvR7Z7Lg7LpQywuGcNqXnUQO2zzvCKjzn2x
# 6hYWKtdQOmbX6XDAihQCQPU0Ew48NN0RK47qCQKtM9UjWt/t02oLq+1ILSXF6/tW
# cHCDA0nP7ThF2kbPHrloxUnj42eQC3E8ee4jQMMe3TH+eNVX+8T5XAIYf0g1rjLQ
# IJcGjp5BqxTHsIL2+/liXp/duwiKFVJ2XSR+HvJVcxkYqolD2332PaE2Qi4yUs3a
# Ag9pst8DXo5CTx/LrkQ2QRUGvuYMMkJItTn0E8irwrHBLltbfxR2LzCCBY0wggR1
# oAMCAQICEA6bGI750C3n79tQ4ghAGFowDQYJKoZIhvcNAQEMBQAwZTELMAkGA1UE
# BhMCVVMxFTATBgNVBAoTDERpZ2lDZXJ0IEluYzEZMBcGA1UECxMQd3d3LmRpZ2lj
# ZXJ0LmNvbTEkMCIGA1UEAxMbRGlnaUNlcnQgQXNzdXJlZCBJRCBSb290IENBMB4X
# DTIyMDgwMTAwMDAwMFoXDTMxMTEwOTIzNTk1OVowYjELMAkGA1UEBhMCVVMxFTAT
# BgNVBAoTDERpZ2lDZXJ0IEluYzEZMBcGA1UECxMQd3d3LmRpZ2ljZXJ0LmNvbTEh
# MB8GA1UEAxMYRGlnaUNlcnQgVHJ1c3RlZCBSb290IEc0MIICIjANBgkqhkiG9w0B
# AQEFAAOCAg8AMIICCgKCAgEAv+aQc2jeu+RdSjwwIjBpM+zCpyUuySE98orYWcLh
# Kac9WKt2ms2uexuEDcQwH/MbpDgW61bGl20dq7J58soR0uRf1gU8Ug9SH8aeFaV+
# vp+pVxZZVXKvaJNwwrK6dZlqczKU0RBEEC7fgvMHhOZ0O21x4i0MG+4g1ckgHWMp
# Lc7sXk7Ik/ghYZs06wXGXuxbGrzryc/NrDRAX7F6Zu53yEioZldXn1RYjgwrt0+n
# MNlW7sp7XeOtyU9e5TXnMcvak17cjo+A2raRmECQecN4x7axxLVqGDgDEI3Y1Dek
# LgV9iPWCPhCRcKtVgkEy19sEcypukQF8IUzUvK4bA3VdeGbZOjFEmjNAvwjXWkmk
# wuapoGfdpCe8oU85tRFYF/ckXEaPZPfBaYh2mHY9WV1CdoeJl2l6SPDgohIbZpp0
# yt5LHucOY67m1O+SkjqePdwA5EUlibaaRBkrfsCUtNJhbesz2cXfSwQAzH0clcOP
# 9yGyshG3u3/y1YxwLEFgqrFjGESVGnZifvaAsPvoZKYz0YkH4b235kOkGLimdwHh
# D5QMIR2yVCkliWzlDlJRR3S+Jqy2QXXeeqxfjT/JvNNBERJb5RBQ6zHFynIWIgnf
# fEx1P2PsIV/EIFFrb7GrhotPwtZFX50g/KEexcCPorF+CiaZ9eRpL5gdLfXZqbId
# 5RsCAwEAAaOCATowggE2MA8GA1UdEwEB/wQFMAMBAf8wHQYDVR0OBBYEFOzX44LS
# cV1kTN8uZz/nupiuHA9PMB8GA1UdIwQYMBaAFEXroq/0ksuCMS1Ri6enIZ3zbcgP
# MA4GA1UdDwEB/wQEAwIBhjB5BggrBgEFBQcBAQRtMGswJAYIKwYBBQUHMAGGGGh0
# dHA6Ly9vY3NwLmRpZ2ljZXJ0LmNvbTBDBggrBgEFBQcwAoY3aHR0cDovL2NhY2Vy
# dHMuZGlnaWNlcnQuY29tL0RpZ2lDZXJ0QXNzdXJlZElEUm9vdENBLmNydDBFBgNV
# HR8EPjA8MDqgOKA2hjRodHRwOi8vY3JsMy5kaWdpY2VydC5jb20vRGlnaUNlcnRB
# c3N1cmVkSURSb290Q0EuY3JsMBEGA1UdIAQKMAgwBgYEVR0gADANBgkqhkiG9w0B
# AQwFAAOCAQEAcKC/Q1xV5zhfoKN0Gz22Ftf3v1cHvZqsoYcs7IVeqRq7IviHGmlU
# Iu2kiHdtvRoU9BNKei8ttzjv9P+Aufih9/Jy3iS8UgPITtAq3votVs/59PesMHqa
# i7Je1M/RQ0SbQyHrlnKhSLSZy51PpwYDE3cnRNTnf+hZqPC/Lwum6fI0POz3A8eH
# qNJMQBk1RmppVLC4oVaO7KTVPeix3P0c2PR3WlxUjG/voVA9/HYJaISfb8rbII01
# YBwCA8sgsKxYoA5AY8WYIsGyWfVVa88nq2x2zm8jLfR+cWojayL/ErhULSd+2DrZ
# 8LaHlv1b0VysGMNNn3O3AamfV6peKOK5lDCCBrQwggScoAMCAQICEA3HrFcF/yGZ
# LkBDIgw6SYYwDQYJKoZIhvcNAQELBQAwYjELMAkGA1UEBhMCVVMxFTATBgNVBAoT
# DERpZ2lDZXJ0IEluYzEZMBcGA1UECxMQd3d3LmRpZ2ljZXJ0LmNvbTEhMB8GA1UE
# AxMYRGlnaUNlcnQgVHJ1c3RlZCBSb290IEc0MB4XDTI1MDUwNzAwMDAwMFoXDTM4
# MDExNDIzNTk1OVowaTELMAkGA1UEBhMCVVMxFzAVBgNVBAoTDkRpZ2lDZXJ0LCBJ
# bmMuMUEwPwYDVQQDEzhEaWdpQ2VydCBUcnVzdGVkIEc0IFRpbWVTdGFtcGluZyBS
# U0E0MDk2IFNIQTI1NiAyMDI1IENBMTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCC
# AgoCggIBALR4MdMKmEFyvjxGwBysddujRmh0tFEXnU2tjQ2UtZmWgyxU7UNqEY81
# FzJsQqr5G7A6c+Gh/qm8Xi4aPCOo2N8S9SLrC6Kbltqn7SWCWgzbNfiR+2fkHUil
# jNOqnIVD/gG3SYDEAd4dg2dDGpeZGKe+42DFUF0mR/vtLa4+gKPsYfwEu7EEbkC9
# +0F2w4QJLVSTEG8yAR2CQWIM1iI5PHg62IVwxKSpO0XaF9DPfNBKS7Zazch8NF5v
# p7eaZ2CVNxpqumzTCNSOxm+SAWSuIr21Qomb+zzQWKhxKTVVgtmUPAW35xUUFREm
# DrMxSNlr/NsJyUXzdtFUUt4aS4CEeIY8y9IaaGBpPNXKFifinT7zL2gdFpBP9qh8
# SdLnEut/GcalNeJQ55IuwnKCgs+nrpuQNfVmUB5KlCX3ZA4x5HHKS+rqBvKWxdCy
# QEEGcbLe1b8Aw4wJkhU1JrPsFfxW1gaou30yZ46t4Y9F20HHfIY4/6vHespYMQmU
# iote8ladjS/nJ0+k6MvqzfpzPDOy5y6gqztiT96Fv/9bH7mQyogxG9QEPHrPV6/7
# umw052AkyiLA6tQbZl1KhBtTasySkuJDpsZGKdlsjg4u70EwgWbVRSX1Wd4+zoFp
# p4Ra+MlKM2baoD6x0VR4RjSpWM8o5a6D8bpfm4CLKczsG7ZrIGNTAgMBAAGjggFd
# MIIBWTASBgNVHRMBAf8ECDAGAQH/AgEAMB0GA1UdDgQWBBTvb1NK6eQGfHrK4pBW
# 9i/USezLTjAfBgNVHSMEGDAWgBTs1+OC0nFdZEzfLmc/57qYrhwPTzAOBgNVHQ8B
# Af8EBAMCAYYwEwYDVR0lBAwwCgYIKwYBBQUHAwgwdwYIKwYBBQUHAQEEazBpMCQG
# CCsGAQUFBzABhhhodHRwOi8vb2NzcC5kaWdpY2VydC5jb20wQQYIKwYBBQUHMAKG
# NWh0dHA6Ly9jYWNlcnRzLmRpZ2ljZXJ0LmNvbS9EaWdpQ2VydFRydXN0ZWRSb290
# RzQuY3J0MEMGA1UdHwQ8MDowOKA2oDSGMmh0dHA6Ly9jcmwzLmRpZ2ljZXJ0LmNv
# bS9EaWdpQ2VydFRydXN0ZWRSb290RzQuY3JsMCAGA1UdIAQZMBcwCAYGZ4EMAQQC
# MAsGCWCGSAGG/WwHATANBgkqhkiG9w0BAQsFAAOCAgEAF877FoAc/gc9EXZxML2+
# C8i1NKZ/zdCHxYgaMH9Pw5tcBnPw6O6FTGNpoV2V4wzSUGvI9NAzaoQk97frPBtI
# j+ZLzdp+yXdhOP4hCFATuNT+ReOPK0mCefSG+tXqGpYZ3essBS3q8nL2UwM+NMvE
# uBd/2vmdYxDCvwzJv2sRUoKEfJ+nN57mQfQXwcAEGCvRR2qKtntujB71WPYAgwPy
# WLKu6RnaID/B0ba2H3LUiwDRAXx1Neq9ydOal95CHfmTnM4I+ZI2rVQfjXQA1WSj
# jf4J2a7jLzWGNqNX+DF0SQzHU0pTi4dBwp9nEC8EAqoxW6q17r0z0noDjs6+BFo+
# z7bKSBwZXTRNivYuve3L2oiKNqetRHdqfMTCW/NmKLJ9M+MtucVGyOxiDf06VXxy
# KkOirv6o02OoXN4bFzK0vlNMsvhlqgF2puE6FndlENSmE+9JGYxOGLS/D284NHNb
# oDGcmWXfwXRy4kbu4QFhOm0xJuF2EZAOk5eCkhSxZON3rGlHqhpB/8MluDezooIs
# 8CVnrpHMiD2wL40mm53+/j7tFaxYKIqL0Q4ssd8xHZnIn/7GELH3IdvG2XlM9q7W
# P/UwgOkw/HQtyRN62JK4S1C8uw3PdBunvAZapsiI5YKdvlarEvf8EA+8hcpSM9LH
# JmyrxaFtoza2zNaQ9k+5t1wwggbtMIIE1aADAgECAhAKgO8YS43xBYLRxHanlXRo
# MA0GCSqGSIb3DQEBCwUAMGkxCzAJBgNVBAYTAlVTMRcwFQYDVQQKEw5EaWdpQ2Vy
# dCwgSW5jLjFBMD8GA1UEAxM4RGlnaUNlcnQgVHJ1c3RlZCBHNCBUaW1lU3RhbXBp
# bmcgUlNBNDA5NiBTSEEyNTYgMjAyNSBDQTEwHhcNMjUwNjA0MDAwMDAwWhcNMzYw
# OTAzMjM1OTU5WjBjMQswCQYDVQQGEwJVUzEXMBUGA1UEChMORGlnaUNlcnQsIElu
# Yy4xOzA5BgNVBAMTMkRpZ2lDZXJ0IFNIQTI1NiBSU0E0MDk2IFRpbWVzdGFtcCBS
# ZXNwb25kZXIgMjAyNSAxMIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEA
# 0EasLRLGntDqrmBWsytXum9R/4ZwCgHfyjfMGUIwYzKomd8U1nH7C8Dr0cVMF3Bs
# fAFI54um8+dnxk36+jx0Tb+k+87H9WPxNyFPJIDZHhAqlUPt281mHrBbZHqRK71E
# m3/hCGC5KyyneqiZ7syvFXJ9A72wzHpkBaMUNg7MOLxI6E9RaUueHTQKWXymOtRw
# JXcrcTTPPT2V1D/+cFllESviH8YjoPFvZSjKs3SKO1QNUdFd2adw44wDcKgH+JRJ
# E5Qg0NP3yiSyi5MxgU6cehGHr7zou1znOM8odbkqoK+lJ25LCHBSai25CFyD23DZ
# gPfDrJJJK77epTwMP6eKA0kWa3osAe8fcpK40uhktzUd/Yk0xUvhDU6lvJukx7jp
# hx40DQt82yepyekl4i0r8OEps/FNO4ahfvAk12hE5FVs9HVVWcO5J4dVmVzix4A7
# 7p3awLbr89A90/nWGjXMGn7FQhmSlIUDy9Z2hSgctaepZTd0ILIUbWuhKuAeNIeW
# rzHKYueMJtItnj2Q+aTyLLKLM0MheP/9w6CtjuuVHJOVoIJ/DtpJRE7Ce7vMRHoR
# on4CWIvuiNN1Lk9Y+xZ66lazs2kKFSTnnkrT3pXWETTJkhd76CIDBbTRofOsNyEh
# zZtCGmnQigpFHti58CSmvEyJcAlDVcKacJ+A9/z7eacCAwEAAaOCAZUwggGRMAwG
# A1UdEwEB/wQCMAAwHQYDVR0OBBYEFOQ7/PIx7f391/ORcWMZUEPPYYzoMB8GA1Ud
# IwQYMBaAFO9vU0rp5AZ8esrikFb2L9RJ7MtOMA4GA1UdDwEB/wQEAwIHgDAWBgNV
# HSUBAf8EDDAKBggrBgEFBQcDCDCBlQYIKwYBBQUHAQEEgYgwgYUwJAYIKwYBBQUH
# MAGGGGh0dHA6Ly9vY3NwLmRpZ2ljZXJ0LmNvbTBdBggrBgEFBQcwAoZRaHR0cDov
# L2NhY2VydHMuZGlnaWNlcnQuY29tL0RpZ2lDZXJ0VHJ1c3RlZEc0VGltZVN0YW1w
# aW5nUlNBNDA5NlNIQTI1NjIwMjVDQTEuY3J0MF8GA1UdHwRYMFYwVKBSoFCGTmh0
# dHA6Ly9jcmwzLmRpZ2ljZXJ0LmNvbS9EaWdpQ2VydFRydXN0ZWRHNFRpbWVTdGFt
# cGluZ1JTQTQwOTZTSEEyNTYyMDI1Q0ExLmNybDAgBgNVHSAEGTAXMAgGBmeBDAEE
# AjALBglghkgBhv1sBwEwDQYJKoZIhvcNAQELBQADggIBAGUqrfEcJwS5rmBB7NEI
# RJ5jQHIh+OT2Ik/bNYulCrVvhREafBYF0RkP2AGr181o2YWPoSHz9iZEN/FPsLST
# wVQWo2H62yGBvg7ouCODwrx6ULj6hYKqdT8wv2UV+Kbz/3ImZlJ7YXwBD9R0oU62
# PtgxOao872bOySCILdBghQ/ZLcdC8cbUUO75ZSpbh1oipOhcUT8lD8QAGB9lctZT
# TOJM3pHfKBAEcxQFoHlt2s9sXoxFizTeHihsQyfFg5fxUFEp7W42fNBVN4ueLace
# Rf9Cq9ec1v5iQMWTFQa0xNqItH3CPFTG7aEQJmmrJTV3Qhtfparz+BW60OiMEgV5
# GWoBy4RVPRwqxv7Mk0Sy4QHs7v9y69NBqycz0BZwhB9WOfOu/CIJnzkQTwtSSpGG
# hLdjnQ4eBpjtP+XB3pQCtv4E5UCSDag6+iX8MmB10nfldPF9SVD7weCC3yXZi/uu
# hqdwkgVxuiMFzGVFwYbQsiGnoa9F5AaAyBjFBtXVLcKtapnMG3VH3EmAp/jsJ3FV
# F3+d1SVDTmjFjLbNFZUWMXuZyvgLfgyPehwJVxwC+UpX2MSey2ueIu9THFVkT+um
# 1vshETaWyQo8gmBto/m3acaP9QsuLj3FNwFlTxq25+T4QwX9xa6ILs84ZPvmpovq
# 90K8eWyG2N01c4IhSOxqt81nMYIFnTCCBZkCAQEwQTAtMSswKQYDVQQDDCJXaW5u
# ZXIgVGVjbm9sb2dpYSBSTU0gQ29kZSBTaWduaW5nAhBz5g8PdNx1ukWTcGHAOULU
# MA0GCWCGSAFlAwQCAQUAoIGEMBgGCisGAQQBgjcCAQwxCjAIoAKAAKECgAAwGQYJ
# KoZIhvcNAQkDMQwGCisGAQQBgjcCAQQwHAYKKwYBBAGCNwIBCzEOMAwGCisGAQQB
# gjcCARUwLwYJKoZIhvcNAQkEMSIEIJtVDy3y2P2FPQ9r8Pxi829wKBnlnHWX9yP6
# TGIMCl99MA0GCSqGSIb3DQEBAQUABIIBgHI1DGjw9Sv2vSmePPSQ/RTCydkswlu5
# 0QTyGMA+eQhxLVGI/kpuyO783p7sxd3miHRPWZprbFwpwvDxdRKBFYRLr9okcT3f
# goLJBvXUcShei8Ao4oypegXGcmDSdLZ6poFMacOHJWTHx26eRCg23KuTbFOs4lRR
# A8jf/z1PE8SW8iA1KlDIVaZEQLzXsnDn4rVHhCxE6PJnkef7qqgg6i7sVXmF9XJi
# 04z6rplZVMCXcdU9tAnd7FGFnOW6OuRuwX+xLflyQoPCN19ZWaNJ3kUzbEFyTECs
# uE3kCJoAcyJabfjxrNKwP7vqApO5V1kIQV+x4SvC18D015bJjPq5Q1GEDD2iP5B0
# fQKFC3+CxY8eJ9TtzDUJMOBt42VkFR6yYNPwkBNp3Z5X9/MEVH+V2u7WfWnEEdHh
# PowyannAXnNtpli09Lajl0BWm+d4T1ecfcV4Fb92/Y+qQlloBs8gVS6zM6rdN87p
# 6A90qD+EssVo3x1epb+9YxCXLvaXguP3i6GCAyYwggMiBgkqhkiG9w0BCQYxggMT
# MIIDDwIBATB9MGkxCzAJBgNVBAYTAlVTMRcwFQYDVQQKEw5EaWdpQ2VydCwgSW5j
# LjFBMD8GA1UEAxM4RGlnaUNlcnQgVHJ1c3RlZCBHNCBUaW1lU3RhbXBpbmcgUlNB
# NDA5NiBTSEEyNTYgMjAyNSBDQTECEAqA7xhLjfEFgtHEdqeVdGgwDQYJYIZIAWUD
# BAIBBQCgaTAYBgkqhkiG9w0BCQMxCwYJKoZIhvcNAQcBMBwGCSqGSIb3DQEJBTEP
# Fw0yNjA4MTgxOTU0MzBaMC8GCSqGSIb3DQEJBDEiBCCGRBpBUzEl40hJxqVoHf5S
# gY3ohPNFcwKWTOgbOJmA5zANBgkqhkiG9w0BAQEFAASCAgBcDnjvYVCASrvcwel+
# AdO1++d/fM23SId3vHqzgxbtPmZTjz0zBbYz/q0UDRGMQqI8+x1syKVlq+KzDu2v
# otbrsz7Lge0ufPGY1Vp5PaeSygl2Mm5BKP/DdsOs4dRw/1RRo/tUS/bsKyntar4F
# 0U3pH733wvjhA9lIHxEGpeG8STzkW2Yzgs5zjJA3jv88/rrcLOPG13ni/iK8ZNzq
# eR7Rzm+HPEZDjz12Y1IEke1LydoojzijXRbhQ3v1h79SCjZYlUfRrLByB8MZ+5BG
# Tvr7RtAsUzqRnLu/aRDSMpyWA611ID64B4bEQE+1vdEZO5rfFO5yjae41bfX/idu
# uTqPlswE3VO2Qm+G7scU2gX8Wahk9VIWAqaD0JIkNDbwcrfrC3f2GENzAZSEW1RB
# CdEDjB8EdLhySsJGRndz+mUkYBRO+UsAkY2p9nN5Sc1tSi3zhgfnXWqAGDPckOWn
# MIU1R1xeTT7fme7+81W9F2W2uHoL+1Z9wMrtfYah/DQ5HIFhg+N2beUhftE3zjmN
# tar/j81hkJ/+dkoDlt4iZbvqfFpaB869Js20cp28YadhmXEs2t/DJrGO1QwMPYE1
# YrhYf3TgZ5OwcvHpxyMJiAt36ttz00Ml367pMfDF0EC2IyFoZtxkWah9Z3zHkumA
# r8hdGG+hvCeeGJ87z+M87DwmfA==
# SIG # End signature block
