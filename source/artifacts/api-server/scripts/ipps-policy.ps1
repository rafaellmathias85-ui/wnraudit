<#
    ipps-policy.ps1 — conector Security & Compliance (Microsoft Purview) da Fase 2.

    Invocado via pwsh por src/lib/exoConnector.ts. Conecta no Security & Compliance
    PowerShell do tenant (Connect-IPPSSession) por autenticacao app-only com o mesmo
    certificado do app "WNR Audit - Exchange" e gerencia o que vive no Purview:
    politicas de retencao/exclusao e politicas de alerta.

    IMPORTANTE: alem do admin consent, o app precisa de um papel de diretorio de
    CONFORMIDADE no tenant (ex.: "Administrador de Conformidade"). Sem ele a sessao
    conecta mas NENHUM cmdlet carrega (o Purview oculta os comandos por papel) — nesse
    caso devolvemos COMPLIANCE_ROLE_MISSING, que o conector trata como "falta configurar".

    Resultado numa linha "WNR_RESULT:<json>"; erro numa linha "EXO_ERROR:<msg>".

    Acoes:
      list-retention / toggle-retention -Name -Enable / delete-retention -Name
      list-alert     / toggle-alert     -Name -Enable
      holds-list                         (retenção com locais, regras, rótulos, casos e holds de eDiscovery)
      holds-exclude-site -Tipo retention|casehold -Name -Url -Modo excecao|local [-Desfazer true]
      toggle-casehold    -Name -Enable
#>
param(
    [Parameter(Mandatory = $true)][string]$Action,
    [Parameter(Mandatory = $true)][string]$AppId,
    [Parameter(Mandatory = $true)][string]$CertPath,
    [Parameter(Mandatory = $true)][string]$CertPassword,
    [Parameter(Mandatory = $true)][string]$Organization,
    [string]$Name,
    [string]$Enable,
    [string]$Tipo,
    [string]$Url,
    [string]$Modo,
    [string]$Desfazer
)

# Nomes/URLs dos locais de uma política ("All" = todos os sites/contas daquele tipo).
function Locais($v) { @(@($v) | Where-Object { $null -ne $_ } | ForEach-Object { if ($_.Name) { [string]$_.Name } else { [string]$_ } } | Where-Object { $_ }) }
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Emit($obj) { Write-Host ("WNR_RESULT:" + ($obj | ConvertTo-Json -Depth 6 -Compress)) }
function Fail($msg) { Write-Host ("EXO_ERROR: " + $msg); exit 1 }

try {
    $pw = ConvertTo-SecureString $CertPassword -AsPlainText -Force
    Import-Module ExchangeOnlineManagement -ErrorAction Stop
    Connect-IPPSSession -AppId $AppId -Organization $Organization `
        -CertificateFilePath $CertPath -CertificatePassword $pw -ShowBanner:$false | Out-Null
}
catch {
    Fail $_.Exception.Message
}

# Papel de conformidade ausente => cmdlets nao carregam. Detecta cedo e devolve
# uma mensagem que o conector classifica como needsSetup.
if (-not (Get-Command Get-RetentionCompliancePolicy -ErrorAction SilentlyContinue)) {
    Fail "COMPLIANCE_ROLE_MISSING O app WNR Audit - Exchange precisa do papel 'Administrador de Conformidade' neste tenant para gerenciar retencao e alertas do Purview."
}

try {
    switch ($Action) {
        # ─── Retencao / exclusao (Purview) ───────────────────────────────────
        'list-retention' {
            $pols = Get-RetentionCompliancePolicy
            $out = @()
            foreach ($p in $pols) {
                $rule = $null
                try { $rule = Get-RetentionComplianceRule -Policy $p.Name -ErrorAction SilentlyContinue | Select-Object -First 1 } catch {}
                $out += [ordered]@{
                    name              = $p.Name
                    isDefault         = $false
                    enabled           = [bool]$p.Enabled
                    mode              = [string]$p.Mode
                    workloads         = [string]$p.Workload
                    retentionDays     = if ($rule) { [string]$rule.RetentionDuration } else { $null }
                    retentionAction   = if ($rule) { [string]$rule.RetentionComplianceAction } else { $null }
                }
            }
            Emit @{ policies = $out }
        }
        'toggle-retention' {
            if (-not $Name) { Fail "Name obrigatorio" }
            $pol = Get-RetentionCompliancePolicy -Identity $Name -ErrorAction SilentlyContinue
            if (-not $pol) { Fail "Politica de retencao '$Name' nao encontrada." }
            if ($pol.RestrictiveRetention -and $Enable -ne 'true') { Fail "PRESERVATION_LOCK A politica '$Name' tem Preservation Lock (bloqueio de preservacao): a Microsoft nao permite desativa-la nem tirar locais dela. So e possivel acrescentar locais ou aumentar a retencao." }
            Set-RetentionCompliancePolicy -Identity $Name -Enabled ([bool]($Enable -eq 'true')) | Out-Null
            Emit @{ ok = $true; name = $Name; enabled = ($Enable -eq 'true') }
        }
        'delete-retention' {
            if (-not $Name) { Fail "Name obrigatorio" }
            if (-not (Get-RetentionCompliancePolicy -Identity $Name -ErrorAction SilentlyContinue)) { Fail "Politica de retencao '$Name' nao encontrada." }
            Remove-RetentionCompliancePolicy -Identity $Name -Confirm:$false
            Emit @{ ok = $true; name = $Name }
        }

        # ─── Alertas (Purview Protection Alerts) ─────────────────────────────
        'list-alert' {
            $alerts = Get-ProtectionAlert
            $out = @()
            foreach ($a in $alerts) {
                $out += [ordered]@{
                    name      = $a.Name
                    isDefault = [bool]$a.IsSystemRule
                    enabled   = (-not [bool]$a.Disabled)
                    category  = [string]$a.Category
                    severity  = [string]$a.Severity
                    threatType = [string]$a.ThreatType
                }
            }
            Emit @{ policies = $out }
        }
        'toggle-alert' {
            if (-not $Name) { Fail "Name obrigatorio" }
            if (-not (Get-ProtectionAlert -Identity $Name -ErrorAction SilentlyContinue)) { Fail "Politica de alerta '$Name' nao encontrada." }
            if ($Enable -eq 'true') { Enable-ProtectionAlert -Identity $Name -Confirm:$false } else { Disable-ProtectionAlert -Identity $Name -Confirm:$false }
            Emit @{ ok = $true; name = $Name; enabled = ($Enable -eq 'true') }
        }

        # ─── Retencao e holds: tudo o que pode impedir exclusao ────────────────
        'holds-list' {
            $pols = @()
            foreach ($p in @(Get-RetentionCompliancePolicy)) {
                $d = Get-RetentionCompliancePolicy -Identity $p.Identity -DistributionDetail
                $regras = @(@(Get-RetentionComplianceRule -Policy $d.Identity -ErrorAction SilentlyContinue) | ForEach-Object {
                    [ordered]@{ nome = [string]$_.Name; duracao = [string]$_.RetentionDuration; acao = [string]$_.RetentionComplianceAction; contarDe = [string]$_.ExpirationDateOption; rotuloPublicado = [string]$_.PublishComplianceTag }
                })
                $pols += [ordered]@{
                    name = [string]$d.Name; guid = [string]$d.Guid; enabled = [bool]$d.Enabled; mode = [string]$d.Mode; type = [string]$d.Type
                    preservationLock = [bool]$d.RestrictiveRetention; adaptive = [bool]$d.IsAdaptivePolicy
                    workloads = @(([string]$d.Workload) -split ',\s*' | Where-Object { $_ })
                    locais = [ordered]@{
                        exchange = Locais $d.ExchangeLocation; exchangeExc = Locais $d.ExchangeLocationException
                        sharepoint = Locais $d.SharePointLocation; sharepointExc = Locais $d.SharePointLocationException
                        onedrive = Locais $d.OneDriveLocation; onedriveExc = Locais $d.OneDriveLocationException
                        grupos = Locais $d.ModernGroupLocation; gruposExc = Locais $d.ModernGroupLocationException
                        teamsCanais = Locais $d.TeamsChannelLocation; teamsChats = Locais $d.TeamsChatLocation
                        escoposAdaptaveis = Locais $d.AdaptiveScopeLocation
                    }
                    regras = $regras; distribuicao = [string]$d.DistributionStatus
                    alteradaEm = if ($d.WhenChangedUTC) { ([datetime]$d.WhenChangedUTC).ToString('yyyy-MM-dd') } else { $null }
                }
            }
            $labels = @(@(Get-ComplianceTag -ErrorAction SilentlyContinue) | ForEach-Object {
                [ordered]@{ name = [string]$_.Name; record = [bool]$_.IsRecordLabel; regulatory = [bool]$_.Regulatory; acao = [string]$_.RetentionAction; duracao = [string]$_.RetentionDuration; tipo = [string]$_.RetentionType }
            })
            $cases = @()
            foreach ($c in @(Get-ComplianceCase -ErrorAction SilentlyContinue)) {
                $holds = @(@(Get-CaseHoldPolicy -Case $c.Identity -DistributionDetail -ErrorAction SilentlyContinue) | ForEach-Object {
                    [ordered]@{ name = [string]$_.Name; enabled = [bool]$_.Enabled; mode = [string]$_.Mode
                        sharepoint = Locais $_.SharePointLocation; exchange = Locais $_.ExchangeLocation; pastasPublicas = Locais $_.PublicFolderLocation; distribuicao = [string]$_.DistributionStatus }
                })
                $cases += [ordered]@{ name = [string]$c.Name; status = [string]$c.Status; tipo = [string]$c.CaseType; holds = $holds }
            }
            Emit @{ policies = $pols; labels = $labels; cases = $cases }
        }
        'holds-exclude-site' {
            # Tira (ou devolve, com -Desfazer true) UM site/OneDrive de uma politica, sem mexer no resto dela.
            if (-not $Name -or -not $Url) { Fail "Name e Url obrigatorios" }
            $volta = ($Desfazer -eq 'true')
            $od = $Url -match '-my\.sharepoint\.com'
            if ($Tipo -eq 'casehold') {
                if (-not (Get-CaseHoldPolicy -Identity $Name -ErrorAction SilentlyContinue)) { Fail "Hold de eDiscovery '$Name' nao encontrado." }
                if ($volta) { Set-CaseHoldPolicy -Identity $Name -AddSharePointLocation $Url | Out-Null } else { Set-CaseHoldPolicy -Identity $Name -RemoveSharePointLocation $Url | Out-Null }
            }
            elseif ($Tipo -eq 'retention') {
                $pol = Get-RetentionCompliancePolicy -Identity $Name -ErrorAction SilentlyContinue
                if (-not $pol) { Fail "Politica de retencao '$Name' nao encontrada." }
                if ($pol.RestrictiveRetention -and -not $volta) { Fail "PRESERVATION_LOCK A politica '$Name' tem Preservation Lock: a Microsoft nao permite tirar locais nem criar excecoes nela." }
                $p = @{ Identity = $Name }
                if ($Modo -eq 'excecao') {
                    # politica com "todos os sites/contas": o site entra (ou sai) da lista de excecoes
                    $chave = if ($od) { if ($volta) { 'RemoveOneDriveLocationException' } else { 'AddOneDriveLocationException' } } else { if ($volta) { 'RemoveSharePointLocationException' } else { 'AddSharePointLocationException' } }
                }
                elseif ($Modo -eq 'local') {
                    # politica com o site listado explicitamente: o site sai (ou volta) da lista de locais
                    $chave = if ($od) { if ($volta) { 'AddOneDriveLocation' } else { 'RemoveOneDriveLocation' } } else { if ($volta) { 'AddSharePointLocation' } else { 'RemoveSharePointLocation' } }
                }
                else { Fail "Modo invalido: use excecao ou local." }
                $p[$chave] = $Url
                Set-RetentionCompliancePolicy @p | Out-Null
            }
            else { Fail "Tipo invalido: use retention ou casehold." }
            Emit @{ ok = $true; tipo = $Tipo; name = $Name; url = $Url; modo = $Modo; desfeito = $volta }
        }
        'toggle-casehold' {
            if (-not $Name) { Fail "Name obrigatorio" }
            if (-not (Get-CaseHoldPolicy -Identity $Name -ErrorAction SilentlyContinue)) { Fail "Hold de eDiscovery '$Name' nao encontrado." }
            Set-CaseHoldPolicy -Identity $Name -Enabled ([bool]($Enable -eq 'true')) | Out-Null
            Emit @{ ok = $true; name = $Name; enabled = ($Enable -eq 'true') }
        }

        # ─── Inventario: QUALQUER politica do Purview ────────────────────────
        'inventory' {
            $cats = New-Object System.Collections.ArrayList
            function Add-Cat([string]$key, [string]$label, $items) {
                $clean = @($items | Where-Object { $null -ne $_ })
                if ($clean.Count -eq 0) { return }
                [void]$cats.Add([ordered]@{ key = $key; label = $label; items = $clean })
            }
            function Add-CatSafe([string]$key, [string]$label, [string]$getCmd, [scriptblock]$build) {
                if (-not (Get-Command $getCmd -ErrorAction SilentlyContinue)) { return }
                try { Add-Cat $key $label (& $build) } catch {}
            }

            Add-CatSafe 'dlp' 'DLP (prevencao de perda de dados)' 'Get-DlpCompliancePolicy' {
                Get-DlpCompliancePolicy | ForEach-Object { [ordered]@{ name = $_.Name; isDefault = $false; enabled = [bool]$_.Enabled; info = [string]$_.Mode } }
            }
            Add-CatSafe 'retentionlabel' 'Rotulos de retencao' 'Get-ComplianceTag' {
                Get-ComplianceTag | ForEach-Object { [ordered]@{ name = $_.Name; isDefault = $false; enabled = $null; info = ([string]$_.RetentionAction + ' ' + [string]$_.RetentionDuration) } }
            }
            Add-CatSafe 'labelpolicy' 'Politicas de rotulo de confidencialidade' 'Get-LabelPolicy' {
                Get-LabelPolicy | ForEach-Object { [ordered]@{ name = $_.Name; isDefault = $false; enabled = $null; info = '' } }
            }
            Add-CatSafe 'sensitivitylabel' 'Rotulos de confidencialidade' 'Get-Label' {
                Get-Label | ForEach-Object { [ordered]@{ name = [string]$_.DisplayName; isDefault = $false; enabled = $null; info = '' } }
            }
            Add-CatSafe 'autolabel' 'Rotulagem automatica' 'Get-AutoSensitivityLabelPolicy' {
                Get-AutoSensitivityLabelPolicy | ForEach-Object { [ordered]@{ name = $_.Name; isDefault = $false; enabled = [bool]$_.Enabled; info = [string]$_.Mode } }
            }

            Emit @{ group = 'purview'; categories = @($cats) }
        }
        default { Fail "Acao desconhecida: $Action" }
    }
}
catch {
    Fail $_.Exception.Message
}
finally {
    try { Disconnect-ExchangeOnline -Confirm:$false -ErrorAction SilentlyContinue | Out-Null } catch {}
}
