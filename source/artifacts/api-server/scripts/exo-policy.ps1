<#
    exo-policy.ps1 — conector Exchange Online da Fase 2 das "Politicas de Alerta".

    Invocado via pwsh (child_process) por src/lib/exoConnector.ts. Conecta no
    Exchange Online do tenant por autenticacao app-only com certificado (app
    "WNR Audit - Exchange") e le/altera politicas que NAO existem no Graph:
    anti-spam (EOP), anti-phishing e mail flow (regras de transporte).

    Resultado numa linha "WNR_RESULT:<json>"; erro numa linha "EXO_ERROR:<msg>".

    Acoes:
      list-antispam / list-antiphish / list-mailflow
      toggle-antispam / toggle-antiphish / toggle-mailflow   -Name -Enable
      create-antispam / create-antiphish / create-mailflow   -Name
      delete-antispam / delete-antiphish / delete-mailflow    -Name
#>
param(
    [Parameter(Mandatory = $true)][string]$Action,
    [Parameter(Mandatory = $true)][string]$AppId,
    [Parameter(Mandatory = $true)][string]$CertPath,
    [Parameter(Mandatory = $true)][string]$CertPassword,
    [Parameter(Mandatory = $true)][string]$Organization,
    [string]$Name,
    [string]$Enable
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Emit($obj) { Write-Host ("WNR_RESULT:" + ($obj | ConvertTo-Json -Depth 6 -Compress)) }
function Fail($msg) { Write-Host ("EXO_ERROR: " + $msg); exit 1 }

# Tenant que nunca teve personalizacao de organizacao exige rodar
# Enable-OrganizationCustomization uma vez (passo unico, seguro) antes de criar
# qualquer politica/regra custom. Habilita e repete o bloco.
function Invoke-WithOrgCustomization([scriptblock]$Block) {
    try { & $Block }
    catch {
        if ($_.Exception.Message -match 'Enable-OrganizationCustomization') {
            try { Enable-OrganizationCustomization -ErrorAction Stop }
            catch { if ($_.Exception.Message -notmatch 'already|not required') { throw } }
            Start-Sleep -Seconds 8
            try { & $Block }
            catch {
                if ($_.Exception.Message -match 'Enable-OrganizationCustomization') {
                    Fail "Habilitei agora a personalizacao da organizacao neste tenant (passo unico da Microsoft). Isso leva alguns minutos para propagar - tente de novo em instantes."
                }
                throw
            }
        }
        else { throw }
    }
}

# Dominios aceitos do tenant — usados pra escopar a regra (o EXO exige ao menos
# uma condicao). Abrangencia tenant-wide; a regra so vale quando ativada.
function Get-TenantDomains {
    $d = @(Get-AcceptedDomain | Select-Object -ExpandProperty DomainName)
    if ($d.Count -eq 0) { Fail "Tenant sem dominios aceitos para escopar a regra." }
    return $d
}

# So carrega os cmdlets que a acao precisa — reduz muito o tempo do Connect.
switch ($Action) {
    'list-antispam'    { $cmds = @('Get-HostedContentFilterPolicy', 'Get-HostedContentFilterRule') }
    'toggle-antispam'  { $cmds = @('Get-HostedContentFilterRule', 'Enable-HostedContentFilterRule', 'Disable-HostedContentFilterRule') }
    'create-antispam'  { $cmds = @('New-HostedContentFilterPolicy', 'New-HostedContentFilterRule', 'Get-HostedContentFilterPolicy', 'Remove-HostedContentFilterPolicy', 'Get-AcceptedDomain', 'Enable-OrganizationCustomization') }
    'delete-antispam'  { $cmds = @('Get-HostedContentFilterPolicy', 'Get-HostedContentFilterRule', 'Remove-HostedContentFilterRule', 'Remove-HostedContentFilterPolicy') }

    'list-antiphish'   { $cmds = @('Get-AntiPhishPolicy', 'Get-AntiPhishRule') }
    'toggle-antiphish' { $cmds = @('Get-AntiPhishRule', 'Enable-AntiPhishRule', 'Disable-AntiPhishRule') }
    'create-antiphish' { $cmds = @('New-AntiPhishPolicy', 'New-AntiPhishRule', 'Get-AntiPhishPolicy', 'Remove-AntiPhishPolicy', 'Get-AcceptedDomain', 'Enable-OrganizationCustomization') }
    'delete-antiphish' { $cmds = @('Get-AntiPhishPolicy', 'Get-AntiPhishRule', 'Remove-AntiPhishRule', 'Remove-AntiPhishPolicy') }

    'list-mailflow'    { $cmds = @('Get-TransportRule') }
    'toggle-mailflow'  { $cmds = @('Get-TransportRule', 'Enable-TransportRule', 'Disable-TransportRule') }
    'create-mailflow'  { $cmds = @('Get-TransportRule', 'New-TransportRule', 'Enable-OrganizationCustomization') }
    'delete-mailflow'  { $cmds = @('Get-TransportRule', 'Remove-TransportRule') }

    # Inventario: carrega o modulo inteiro (sem -CommandName) pra enumerar
    # qualquer tipo de politica, inclusive os que nao gerenciamos.
    'inventory'        { $cmds = $null }
    # Litigation Hold (caixas de e-mail) e holds da organização: só leitura
    'list-litigation'  { $cmds = @('Get-Mailbox', 'Get-OrganizationConfig') }

    default            { Fail "Acao desconhecida: $Action" }
}

try {
    $pw = ConvertTo-SecureString $CertPassword -AsPlainText -Force
    Import-Module ExchangeOnlineManagement -ErrorAction Stop
    if ($cmds) {
        Connect-ExchangeOnline -AppId $AppId -Organization $Organization `
            -CertificateFilePath $CertPath -CertificatePassword $pw `
            -ShowBanner:$false -CommandName $cmds -ErrorAction Stop | Out-Null
    }
    else {
        Connect-ExchangeOnline -AppId $AppId -Organization $Organization `
            -CertificateFilePath $CertPath -CertificatePassword $pw `
            -ShowBanner:$false -ErrorAction Stop | Out-Null
    }
}
catch {
    Fail $_.Exception.Message
}

try {
    switch ($Action) {
        # ─── Anti-spam (Hosted Content Filter) ───────────────────────────────
        'list-antispam' {
            $pols = Get-HostedContentFilterPolicy
            $rules = Get-HostedContentFilterRule
            $out = @()
            foreach ($p in $pols) {
                $rule = $rules | Where-Object { $_.HostedContentFilterPolicy -eq $p.Name } | Select-Object -First 1
                $out += [ordered]@{
                    name                     = $p.Name
                    isDefault                = [bool]$p.IsDefault
                    enabled                  = if ($p.IsDefault) { $true } elseif ($rule) { ($rule.State -eq 'Enabled') } else { $false }
                    priority                 = if ($rule) { $rule.Priority } else { $null }
                    bulkThreshold            = $p.BulkThreshold
                    spamAction               = [string]$p.SpamAction
                    highConfidenceSpamAction = [string]$p.HighConfidenceSpamAction
                    phishSpamAction          = [string]$p.PhishSpamAction
                }
            }
            Emit @{ policies = $out }
        }
        'toggle-antispam' {
            if (-not $Name) { Fail "Name obrigatorio" }
            $rule = Get-HostedContentFilterRule -Identity $Name -ErrorAction SilentlyContinue
            if (-not $rule) { Fail "A politica '$Name' nao tem regra propria (a politica padrao nao pode ser ativada/desativada)." }
            if ($Enable -eq 'true') { Enable-HostedContentFilterRule -Identity $rule.Name -Confirm:$false } else { Disable-HostedContentFilterRule -Identity $rule.Name -Confirm:$false }
            Emit @{ ok = $true; name = $Name; enabled = ($Enable -eq 'true') }
        }
        'create-antispam' {
            if (-not $Name) { Fail "Name obrigatorio" }
            if (Get-HostedContentFilterPolicy -Identity $Name -ErrorAction SilentlyContinue) { Fail "Ja existe uma politica de anti-spam chamada '$Name'." }
            Invoke-WithOrgCustomization {
                New-HostedContentFilterPolicy -Name $Name -BulkThreshold 6 -MarkAsSpamBulkMail On `
                    -SpamAction MoveToJmf -HighConfidenceSpamAction Quarantine -PhishSpamAction Quarantine `
                    -BulkSpamAction MoveToJmf -QuarantineRetentionPeriod 30 | Out-Null
            }
            try { New-HostedContentFilterRule -Name $Name -HostedContentFilterPolicy $Name -RecipientDomainIs (Get-TenantDomains) -Enabled $false | Out-Null }
            catch { Remove-HostedContentFilterPolicy -Identity $Name -Confirm:$false -ErrorAction SilentlyContinue; throw }
            Emit @{ ok = $true; name = $Name; enabled = $false }
        }
        'delete-antispam' {
            if (-not $Name) { Fail "Name obrigatorio" }
            $pol = Get-HostedContentFilterPolicy -Identity $Name -ErrorAction SilentlyContinue
            if (-not $pol) { Fail "Politica '$Name' nao encontrada." }
            if ($pol.IsDefault) { Fail "A politica padrao do tenant nao pode ser excluida." }
            Get-HostedContentFilterRule -ErrorAction SilentlyContinue | Where-Object { $_.HostedContentFilterPolicy -eq $Name } | ForEach-Object { Remove-HostedContentFilterRule -Identity $_.Name -Confirm:$false }
            Remove-HostedContentFilterPolicy -Identity $Name -Confirm:$false
            Emit @{ ok = $true; name = $Name }
        }

        # ─── Anti-phishing ───────────────────────────────────────────────────
        'list-antiphish' {
            $pols = Get-AntiPhishPolicy
            $rules = Get-AntiPhishRule
            $out = @()
            foreach ($p in $pols) {
                $rule = $rules | Where-Object { $_.AntiPhishPolicy -eq $p.Name } | Select-Object -First 1
                $out += [ordered]@{
                    name                   = $p.Name
                    isDefault              = [bool]$p.IsDefault
                    enabled                = if ($p.IsDefault) { $true } elseif ($rule) { ($rule.State -eq 'Enabled') } else { $false }
                    priority               = if ($rule) { $rule.Priority } else { $null }
                    enableSpoofIntelligence = [bool]$p.EnableSpoofIntelligence
                    enableMailboxIntelligence = [bool]$p.EnableMailboxIntelligence
                    dmarcRejectAction      = [string]$p.DmarcRejectAction
                    firstContactSafetyTips = [bool]$p.EnableFirstContactSafetyTips
                }
            }
            Emit @{ policies = $out }
        }
        'toggle-antiphish' {
            if (-not $Name) { Fail "Name obrigatorio" }
            $rule = Get-AntiPhishRule -Identity $Name -ErrorAction SilentlyContinue
            if (-not $rule) { Fail "A politica '$Name' nao tem regra propria (a politica padrao nao pode ser ativada/desativada)." }
            if ($Enable -eq 'true') { Enable-AntiPhishRule -Identity $rule.Name -Confirm:$false } else { Disable-AntiPhishRule -Identity $rule.Name -Confirm:$false }
            Emit @{ ok = $true; name = $Name; enabled = ($Enable -eq 'true') }
        }
        'create-antiphish' {
            if (-not $Name) { Fail "Name obrigatorio" }
            if (Get-AntiPhishPolicy -Identity $Name -ErrorAction SilentlyContinue) { Fail "Ja existe uma politica de anti-phishing chamada '$Name'." }
            # Params universais do EOP (sem depender de licenca Defender):
            # spoof intelligence + dica de primeiro contato.
            Invoke-WithOrgCustomization {
                New-AntiPhishPolicy -Name $Name -EnableSpoofIntelligence $true -EnableFirstContactSafetyTips $true | Out-Null
            }
            try { New-AntiPhishRule -Name $Name -AntiPhishPolicy $Name -RecipientDomainIs (Get-TenantDomains) -Enabled $false | Out-Null }
            catch { Remove-AntiPhishPolicy -Identity $Name -Confirm:$false -ErrorAction SilentlyContinue; throw }
            Emit @{ ok = $true; name = $Name; enabled = $false }
        }
        'delete-antiphish' {
            if (-not $Name) { Fail "Name obrigatorio" }
            $pol = Get-AntiPhishPolicy -Identity $Name -ErrorAction SilentlyContinue
            if (-not $pol) { Fail "Politica '$Name' nao encontrada." }
            if ($pol.IsDefault) { Fail "A politica padrao do tenant nao pode ser excluida." }
            Get-AntiPhishRule -ErrorAction SilentlyContinue | Where-Object { $_.AntiPhishPolicy -eq $Name } | ForEach-Object { Remove-AntiPhishRule -Identity $_.Name -Confirm:$false }
            Remove-AntiPhishPolicy -Identity $Name -Confirm:$false
            Emit @{ ok = $true; name = $Name }
        }

        # ─── Mail flow (regras de transporte) ────────────────────────────────
        'list-mailflow' {
            $rules = Get-TransportRule
            $out = @()
            foreach ($r in $rules) {
                $out += [ordered]@{
                    name        = $r.Name
                    isDefault   = $false
                    enabled     = ($r.State -eq 'Enabled')
                    priority    = $r.Priority
                    mode        = [string]$r.Mode
                    description = [string]$r.Description
                }
            }
            Emit @{ policies = $out }
        }
        'toggle-mailflow' {
            if (-not $Name) { Fail "Name obrigatorio" }
            if (-not (Get-TransportRule -Identity $Name -ErrorAction SilentlyContinue)) { Fail "Regra de transporte '$Name' nao encontrada." }
            if ($Enable -eq 'true') { Enable-TransportRule -Identity $Name -Confirm:$false } else { Disable-TransportRule -Identity $Name -Confirm:$false }
            Emit @{ ok = $true; name = $Name; enabled = ($Enable -eq 'true') }
        }
        'create-mailflow' {
            if (-not $Name) { Fail "Name obrigatorio" }
            if (Get-TransportRule -Identity $Name -ErrorAction SilentlyContinue) { Fail "Ja existe uma regra de transporte chamada '$Name'." }
            # Template seguro e comum: aviso de remetente externo. Nasce DESLIGADA.
            $banner = '<div style="border:1px solid #c33;background:#fdecea;padding:8px;font-family:sans-serif;font-size:13px;color:#611a15;">[Aviso] Este e-mail veio de FORA da organizacao. Nao clique em links nem abra anexos se nao reconhecer o remetente.</div>'
            Invoke-WithOrgCustomization {
                New-TransportRule -Name $Name -FromScope NotInOrganization -SentToScope InOrganization `
                    -ApplyHtmlDisclaimerLocation Prepend -ApplyHtmlDisclaimerText $banner `
                    -ApplyHtmlDisclaimerFallbackAction Wrap -Enabled $false | Out-Null
            }
            Emit @{ ok = $true; name = $Name; enabled = $false }
        }
        'delete-mailflow' {
            if (-not $Name) { Fail "Name obrigatorio" }
            if (-not (Get-TransportRule -Identity $Name -ErrorAction SilentlyContinue)) { Fail "Regra de transporte '$Name' nao encontrada." }
            Remove-TransportRule -Identity $Name -Confirm:$false
            Emit @{ ok = $true; name = $Name }
        }

        # ─── Litigation Hold: caixas presas (não afeta SharePoint, mas entra no levantamento) ──
        'list-litigation' {
            $mbs = @(@(Get-Mailbox -ResultSize Unlimited -Filter "LitigationHoldEnabled -eq `$true") | ForEach-Object {
                [ordered]@{ caixa = [string]$_.UserPrincipalName; duracao = [string]$_.LitigationHoldDuration; desde = if ($_.LitigationHoldDate) { ([datetime]$_.LitigationHoldDate).ToString('yyyy-MM-dd') } else { $null }; por = [string]$_.LitigationHoldOwner }
            })
            $org = @(@((Get-OrganizationConfig).InPlaceHolds) | Where-Object { $_ } | ForEach-Object { [string]$_ })
            Emit @{ caixas = $mbs; holdsDaOrganizacao = $org }
        }

        # ─── Inventario: QUALQUER politica do Exchange/EOP/Defender ───────────
        'inventory' {
            $cats = New-Object System.Collections.ArrayList
            # Filtra nulos (Get-* vazio vira $null no pipeline) e omite categorias sem itens.
            function Add-Cat([string]$key, [string]$label, $items) {
                $clean = @($items | Where-Object { $null -ne $_ })
                if ($clean.Count -eq 0) { return }
                [void]$cats.Add([ordered]@{ key = $key; label = $label; items = $clean })
            }
            # Estado "ligado" de uma politica com regra separada: olha a State da regra ligada a ela.
            function RuleState($rules, [string]$prop, [string]$name) {
                $r = $rules | Where-Object { $_.$prop -eq $name } | Select-Object -First 1
                if ($r) { return [bool]($r.State -eq 'Enabled') } else { return $null }
            }
            function Add-CatSafe([string]$key, [string]$label, [string]$getCmd, [scriptblock]$build) {
                if (-not (Get-Command $getCmd -ErrorAction SilentlyContinue)) { return }
                try { Add-Cat $key $label (& $build) } catch {}
            }

            Add-CatSafe 'outboundspam' 'Spam de saida' 'Get-HostedOutboundSpamFilterPolicy' {
                $rules = Get-HostedOutboundSpamFilterRule -ErrorAction SilentlyContinue
                Get-HostedOutboundSpamFilterPolicy | ForEach-Object {
                    [ordered]@{ name = $_.Name; isDefault = [bool]$_.IsDefault; enabled = $(if ($_.IsDefault) { $true } else { RuleState $rules 'HostedOutboundSpamFilterPolicy' $_.Name }); info = '' }
                }
            }
            Add-CatSafe 'connectionfilter' 'Filtro de conexao (IP)' 'Get-HostedConnectionFilterPolicy' {
                Get-HostedConnectionFilterPolicy | ForEach-Object {
                    [ordered]@{ name = $_.Name; isDefault = [bool]$_.IsDefault; enabled = $true; info = ("Permitidos: " + @($_.IPAllowList).Count + " | Bloqueados: " + @($_.IPBlockList).Count) }
                }
            }
            Add-CatSafe 'malware' 'Anti-malware' 'Get-MalwareFilterPolicy' {
                $rules = Get-MalwareFilterRule -ErrorAction SilentlyContinue
                Get-MalwareFilterPolicy | ForEach-Object {
                    [ordered]@{ name = $_.Name; isDefault = [bool]$_.IsDefault; enabled = $(if ($_.IsDefault) { $true } else { RuleState $rules 'MalwareFilterPolicy' $_.Name }); info = '' }
                }
            }
            Add-CatSafe 'safeattachment' 'Anexos Seguros (Defender)' 'Get-SafeAttachmentPolicy' {
                $rules = Get-SafeAttachmentRule -ErrorAction SilentlyContinue
                Get-SafeAttachmentPolicy | ForEach-Object {
                    [ordered]@{ name = $_.Name; isDefault = $false; enabled = (RuleState $rules 'SafeAttachmentPolicy' $_.Name); info = [string]$_.Action }
                }
            }
            Add-CatSafe 'safelinks' 'Links Seguros (Defender)' 'Get-SafeLinksPolicy' {
                $rules = Get-SafeLinksRule -ErrorAction SilentlyContinue
                Get-SafeLinksPolicy | ForEach-Object {
                    [ordered]@{ name = $_.Name; isDefault = $false; enabled = (RuleState $rules 'SafeLinksPolicy' $_.Name); info = '' }
                }
            }
            Add-CatSafe 'journal' 'Regras de diario (journaling)' 'Get-JournalRule' {
                Get-JournalRule | ForEach-Object { [ordered]@{ name = $_.Name; isDefault = $false; enabled = $null; info = [string]$_.JournalEmailAddress } }
            }
            Add-CatSafe 'dkim' 'Assinatura DKIM' 'Get-DkimSigningConfig' {
                Get-DkimSigningConfig | ForEach-Object { [ordered]@{ name = $_.Name; isDefault = $false; enabled = [bool]$_.Enabled; info = '' } }
            }
            Add-CatSafe 'preseteop' 'Seguranca predefinida (EOP)' 'Get-EOPProtectionPolicyRule' {
                Get-EOPProtectionPolicyRule | ForEach-Object { [ordered]@{ name = $_.Name; isDefault = $false; enabled = [bool]($_.State -eq 'Enabled'); info = '' } }
            }
            Add-CatSafe 'presetatp' 'Seguranca predefinida (Defender)' 'Get-ATPProtectionPolicyRule' {
                Get-ATPProtectionPolicyRule | ForEach-Object { [ordered]@{ name = $_.Name; isDefault = $false; enabled = [bool]($_.State -eq 'Enabled'); info = '' } }
            }
            Add-CatSafe 'mrmretention' 'Retencao de caixa (MRM)' 'Get-RetentionPolicy' {
                Get-RetentionPolicy | ForEach-Object { [ordered]@{ name = $_.Name; isDefault = [bool]$_.IsDefault; enabled = $null; info = '' } }
            }

            Emit @{ group = 'exchange'; categories = @($cats) }
        }
    }
}
catch {
    Fail $_.Exception.Message
}
finally {
    try { Disconnect-ExchangeOnline -Confirm:$false -ErrorAction SilentlyContinue | Out-Null } catch {}
}
