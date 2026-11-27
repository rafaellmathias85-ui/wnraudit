param(
    [Parameter(Mandatory = $true, ParameterSetName = "Cert")]
    [Parameter(Mandatory = $true, ParameterSetName = "Delegated")]
    [string]$SiteUrl,

    [Parameter(Mandatory = $true, ParameterSetName = "Cert")]
    [Parameter(Mandatory = $true, ParameterSetName = "Delegated")]
    [ValidateSet("get-policy", "set-policy", "delete", "delete-status", "report", "report-status")]
    [string]$Action,

    [Parameter(Mandatory = $true, ParameterSetName = "Cert")]
    [string]$ClientId,
    [Parameter(Mandatory = $true, ParameterSetName = "Cert")]
    [string]$CertPath,
    [Parameter(Mandatory = $true, ParameterSetName = "Cert")]
    [string]$CertPassword,
    [Parameter(Mandatory = $true, ParameterSetName = "Cert")]
    [string]$TenantId,

    [Parameter(Mandatory = $true, ParameterSetName = "Delegated")]
    [string]$AccessToken,

    [int]$ExpireAfterDays = 30,
    [int]$MajorVersions = 500,
    [int]$MajorWithMinorVersions = 10,
    [string]$ReportUrl
)

$ErrorActionPreference = "Stop"
$WarningPreference = "SilentlyContinue"

# Marcador único antes do JSON final — o host do PowerShell pode reordenar
# streams (warning vs success) quando os dois vão pro mesmo stdout, então não
# dá pra confiar em "é a última linha". Com um prefixo exclusivo, o Node
# encontra a linha certa não importa a ordem.
$MARKER = "WNR_RESULT:"

function Write-Result([string]$Json) {
    Write-Output ($MARKER + $Json)
}

try {
    if ($PSCmdlet.ParameterSetName -eq "Delegated") {
        Connect-PnPOnline -Url $SiteUrl -AccessToken $AccessToken 3>$null | Out-Null
    } else {
        $pw = ConvertTo-SecureString $CertPassword -AsPlainText -Force
        Connect-PnPOnline -Url $SiteUrl -ClientId $ClientId -CertificatePath $CertPath -CertificatePassword $pw -Tenant $TenantId 3>$null | Out-Null
    }

    switch ($Action) {
        "get-policy" {
            $result = Get-PnPSiteVersionPolicy 3>$null | ConvertTo-Json -Depth 5 -Compress
            Write-Result $result
        }
        "set-policy" {
            # "ApplyToExistingDocumentLibraries" exige usuário delegado (rejeita
            # app-only) — com certificado só aplicamos o go-forward (bibliotecas
            # novas), que funciona de forma confiável nos dois modos.
            if ($PSCmdlet.ParameterSetName -eq "Delegated") {
                Set-PnPSiteVersionPolicy `
                    -EnableAutoExpirationVersionTrim $false `
                    -MajorVersions $MajorVersions `
                    -MajorWithMinorVersions $MajorWithMinorVersions `
                    -ExpireVersionsAfterDays $ExpireAfterDays `
                    -ApplyToNewDocumentLibraries `
                    -ApplyToExistingDocumentLibraries 3>$null | Out-Null
            } else {
                Set-PnPSiteVersionPolicy `
                    -EnableAutoExpirationVersionTrim $false `
                    -MajorVersions $MajorVersions `
                    -ExpireVersionsAfterDays $ExpireAfterDays `
                    -ApplyToNewDocumentLibraries 3>$null | Out-Null
            }
            Write-Result '{"ok":true}'
        }
        "delete" {
            # Só funciona com usuário delegado — o Graph/SharePoint rejeita
            # explicitamente "Cannot call this API with an app-only principal"
            # pra esse job específico.
            New-PnPSiteFileVersionBatchDeleteJob -DeleteBeforeDays $ExpireAfterDays -Force 3>$null | Out-Null
            Write-Result '{"ok":true}'
        }
        "delete-status" {
            $result = Get-PnPSiteFileVersionBatchDeleteJobStatus 3>$null | ConvertTo-Json -Depth 5 -Compress
            Write-Result $result
        }
        "report" {
            # Também só funciona com usuário delegado.
            if (-not $ReportUrl) { throw "ReportUrl é obrigatório para a ação 'report'" }
            New-PnPSiteFileVersionExpirationReportJob -ReportUrl $ReportUrl 3>$null | Out-Null
            Write-Result '{"ok":true}'
        }
        "report-status" {
            if (-not $ReportUrl) { throw "ReportUrl é obrigatório para a ação 'report-status'" }
            $result = Get-PnPSiteFileVersionExpirationReportJobStatus -ReportUrl $ReportUrl 3>$null | ConvertTo-Json -Depth 5 -Compress
            Write-Result $result
        }
    }
} catch {
    Write-Host ("PNP_ERROR: " + $_.Exception.Message)
    exit 1
}
