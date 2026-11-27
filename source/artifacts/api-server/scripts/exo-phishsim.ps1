<#
    exo-phishsim.ps1 — simulacao de phishing no Exchange Online do cliente (13/11/2026).

    Invocado por src/lib/exoConnector.ts (mesmo app "WNR Audit - Exchange", certificado).
    Resultado numa linha "WNR_RESULT:<json>"; erro numa linha "EXO_ERROR:<msg>".

    Acoes:
      phishsim-status   le a "entrega avancada" de simulacao (dominios, IPs, URLs)
      phishsim-setup    cria/completa a entrega avancada  -Domain -Ip -Urls (separadas por virgula)
      phishsim-trace    rastreio das mensagens enviadas    -Sender (virgula) -Start (aaaa-mm-dd)

    A entrega avancada e o mecanismo oficial da Microsoft para simulacoes de terceiros
    autorizadas: o e-mail chega na caixa de entrada sem filtro e os links nao sao
    detonados pelo Safe Links. So vale para o dominio + IP informados.
#>
param(
    [Parameter(Mandatory = $true)][string]$Action,
    [Parameter(Mandatory = $true)][string]$AppId,
    [Parameter(Mandatory = $true)][string]$CertPath,
    [Parameter(Mandatory = $true)][string]$CertPassword,
    [Parameter(Mandatory = $true)][string]$Organization,
    [string]$Domain,
    [string]$Ip,
    [string]$Urls,
    [string]$Sender,
    [string]$Start
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Emit($obj) { Write-Host ("WNR_RESULT:" + ($obj | ConvertTo-Json -Depth 6 -Compress)) }
function Fail($msg) { Write-Host ("EXO_ERROR: " + $msg); exit 1 }
function Lista([string]$s) { @($s -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }

switch ($Action) {
    'phishsim-status' { $cmds = @('Get-PhishSimOverridePolicy', 'Get-ExoPhishSimOverrideRule', 'Get-TenantAllowBlockListItems') }
    'phishsim-setup'  { $cmds = @('Get-PhishSimOverridePolicy', 'New-PhishSimOverridePolicy', 'Get-ExoPhishSimOverrideRule', 'New-ExoPhishSimOverrideRule', 'Set-ExoPhishSimOverrideRule', 'Get-TenantAllowBlockListItems', 'New-TenantAllowBlockListItems') }
    'phishsim-trace'  { $cmds = @('Get-MessageTraceV2') }
    default           { Fail "Acao desconhecida: $Action" }
}

try {
    $pw = ConvertTo-SecureString $CertPassword -AsPlainText -Force
    Import-Module ExchangeOnlineManagement -ErrorAction Stop
    Connect-ExchangeOnline -AppId $AppId -Organization $Organization `
        -CertificateFilePath $CertPath -CertificatePassword $pw `
        -ShowBanner:$false -CommandName $cmds -ErrorAction Stop | Out-Null
}
catch { Fail $_.Exception.Message }

# URLs de simulacao NAO ficam na regra: sao itens "AdvancedDelivery" da lista de permissoes do tenant
function UrlsSimulacao {
    @(Get-TenantAllowBlockListItems -ListType Url -ListSubType AdvancedDelivery -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.Value })
}

function Estado {
    $pol = Get-PhishSimOverridePolicy -ErrorAction SilentlyContinue | Select-Object -First 1
    $rule = Get-ExoPhishSimOverrideRule -ErrorAction SilentlyContinue | Select-Object -First 1
    [ordered]@{
        policy   = if ($pol) { [string]$pol.Name } else { $null }
        enabled  = if ($pol) { [bool]$pol.Enabled } else { $false }
        rule     = if ($rule) { [string]$rule.Identity } else { $null }
        domains  = if ($rule) { @($rule.Domains | ForEach-Object { [string]$_ }) } else { @() }
        ips      = if ($rule) { @($rule.SenderIpRanges | ForEach-Object { [string]$_ }) } else { @() }
        urls     = @(UrlsSimulacao)
    }
}

try {
    switch ($Action) {
        'phishsim-status' { Emit (Estado) }

        'phishsim-setup' {
            $dom = Lista $Domain; $ips = Lista $Ip; $url = Lista $Urls
            if ($dom.Count -eq 0 -or $ips.Count -eq 0) { Fail "Dominio e IP sao obrigatorios" }
            if (-not (Get-PhishSimOverridePolicy -ErrorAction SilentlyContinue)) {
                New-PhishSimOverridePolicy -Name PhishSimOverridePolicy | Out-Null
            }
            $rule = Get-ExoPhishSimOverrideRule -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $rule) {
                New-ExoPhishSimOverrideRule -Policy 'PhishSimOverridePolicy' -Domains $dom -SenderIpRanges $ips | Out-Null
            }
            else {
                # acrescenta so o que falta, sem tirar o que o cliente ja tiver (outra ferramenta)
                $fd = @($dom | Where-Object { @($rule.Domains) -notcontains $_ })
                $fi = @($ips | Where-Object { @($rule.SenderIpRanges) -notcontains $_ })
                $p = @{ Identity = $rule.Identity }
                if ($fd.Count) { $p.AddDomains = $fd }
                if ($fi.Count) { $p.AddSenderIpRanges = $fi }
                if ($p.Count -gt 1) { Set-ExoPhishSimOverrideRule @p | Out-Null }
            }
            # URLs de simulacao (links do e-mail): lista de permissoes, tipo AdvancedDelivery, sem expirar
            $atuais = @(UrlsSimulacao)
            $fu = @($url | Where-Object { $atuais -notcontains $_ })
            if ($fu.Count) {
                New-TenantAllowBlockListItems -Allow -ListType Url -ListSubType AdvancedDelivery -Entries $fu -NoExpiration | Out-Null
            }
            Emit (Estado)
        }

        'phishsim-trace' {
            $de = Lista $Sender
            if ($de.Count -eq 0 -or -not $Start) { Fail "Sender e Start sao obrigatorios" }
            $ini = [datetime]::ParseExact($Start, 'yyyy-MM-dd', $null)
            $agora = (Get-Date).ToUniversalTime().AddMinutes(5)
            if ($ini -lt $agora.AddDays(-89)) { $ini = $agora.AddDays(-89) } # o rastreio guarda 90 dias
            # cada consulta aceita no maximo 10 dias: percorre em janelas
            $msgs = @()
            $a = $ini
            while ($a -lt $agora) {
                $b = $a.AddDays(10); if ($b -gt $agora) { $b = $agora }
                $msgs += @(Get-MessageTraceV2 -SenderAddress $de -StartDate $a -EndDate $b -ResultSize 5000)
                $a = $b
            }
            # ultimo status de cada destinatario
            $out = @($msgs | Sort-Object Received | Group-Object RecipientAddress | ForEach-Object {
                $m = $_.Group | Select-Object -Last 1
                [ordered]@{ recipient = ([string]$m.RecipientAddress).ToLower(); status = [string]$m.Status; received = $m.Received.ToString('o') }
            })
            Emit @{ messages = $out }
        }
    }
}
catch { Fail $_.Exception.Message }
finally { Disconnect-ExchangeOnline -Confirm:$false -ErrorAction SilentlyContinue | Out-Null }
