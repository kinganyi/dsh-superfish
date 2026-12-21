<#
.SYNOPSIS
  Read-only NTFS ACL probe for the SuperFish remote-avatar Phase 1 gate (owner decision A).

.DESCRIPTION
  Evaluates one path (optionally every descendant with -Recurse) and writes one JSON document
  to stdout. It never modifies ACLs, files, or directories; it only reads security descriptors
  and file attributes.

  safe=true is fail-closed and is returned ONLY when every evaluated object satisfies ALL of:
    * exists, and no ancestor is a reparse point
    * the object itself is not a reparse point (symlink / junction / mount point)
    * AreAccessRulesProtected is true (no inherited ACEs on the object)
    * every ACE is an Allow ACE whose SID is in -AllowedSid (no deny ACE, no non-allowlist ACE)
    * every SID resolves to an account (no unknown/unresolvable ACE identity)
    * the owner SID is in -AllowedSid (an owner can rewrite the DACL)
    * the ACL could be enumerated and every field verified (no 'unverifiable' items)
  With -Recurse the top-level safe value is the conjunction of the root and all descendants.

  With -Recurse, reparse-point children are reported as unsafe and are NOT followed.

.PARAMETER Root
  Path of the directory or file to evaluate. A relative path is resolved with GetFullPath.

.PARAMETER AllowedSid
  Exact allowlist as one or more SIDs, e.g. 'S-1-5-18,S-1-5-32-544,S-1-5-21-...-1001'.
  A leading '*' is accepted. Account names are resolved to a SID and are recorded, but
  SIDs are strongly preferred. Pass exact SIDs, never broad group names such as Users.

.PARAMETER Recurse
  Also evaluate every descendant (reparse points are reported but not followed) and make
  the top-level safe value the conjunction of all evaluated objects.

.OUTPUTS
  A single JSON document on stdout. Exit codes:
    0 = safe=true  (v2 gate passes for the evaluated object set)
    2 = safe=false (fail-closed: v2 must stay disabled; includes missing/unverifiable paths)
    3 = invalid arguments or failed to build the JSON report (also fail-closed)

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File acl-probe.ps1 `
    -Root 'D:\app\superfish-avatar-phase1-acl' `
    -AllowedSid 'S-1-5-18,S-1-5-32-544,S-1-5-21-2122467694-2612891349-3753471783-1001'

.NOTES
  Version acl-probe/1.0. PowerShell 5.1 compatible. Read-only.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Root,

    [Parameter(Mandatory = $true, Position = 1)]
    [string[]]$AllowedSid,

    [switch]$Recurse
)

$ErrorActionPreference = 'Stop'
$script:ProbeVersion = 'acl-probe/1.0'
$script:UnverifiableMask = [int64]4294967295

function Resolve-Allowlist {
    param([string[]]$Raw)
    $resolved = New-Object System.Collections.ArrayList
    $invalid = New-Object System.Collections.ArrayList
    $seen = @{}
    foreach ($chunk in $Raw) {
        foreach ($tokenRaw in ($chunk -split '[,;\s]+')) {
            $token = $tokenRaw.Trim()
            if (-not $token) { continue }
            $t = $token
            if ($t.StartsWith('*')) { $t = $t.Substring(1) }
            $key = $t.ToUpperInvariant()
            if ($seen.ContainsKey($key)) { continue }
            $seen[$key] = $true
            $sid = $null
            if ($t -match '^S-\d+(-\d+)+$') {
                try { $sid = (New-Object System.Security.Principal.SecurityIdentifier($t)).Value } catch { $sid = $null }
            }
            if (-not $sid) {
                try {
                    $nt = New-Object System.Security.Principal.NTAccount($t)
                    $sid = $nt.Translate([System.Security.Principal.SecurityIdentifier]).Value
                } catch { $sid = $null }
            }
            if ($sid) {
                $name = $sid
                try { $name = (New-Object System.Security.Principal.SecurityIdentifier($sid)).Translate([System.Security.Principal.NTAccount]).Value } catch { }
                [void]$resolved.Add([ordered]@{ input = $token; sid = $sid; name = $name })
            } else {
                [void]$invalid.Add($token)
            }
        }
    }
    return @{ Resolved = @($resolved); Invalid = @($invalid) }
}

function Get-SidName {
    param([string]$Sid)
    try { return (New-Object System.Security.Principal.SecurityIdentifier($Sid)).Translate([System.Security.Principal.NTAccount]).Value }
    catch { return $null }
}

function Get-AncestorReparsePoints {
    param([string]$FullPath)
    $hits = New-Object System.Collections.ArrayList
    try { $parent = [System.IO.Path]::GetDirectoryName($FullPath) } catch { return @() }
    while ($parent) {
        try {
            if ([System.IO.Directory]::Exists($parent) -or [System.IO.File]::Exists($parent)) {
                $attr = [System.IO.File]::GetAttributes($parent)
                if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { [void]$hits.Add($parent) }
            }
        } catch { }
        $next = $null
        try { $next = [System.IO.Path]::GetDirectoryName($parent) } catch { $next = $null }
        if (-not $next -or $next -eq $parent) { break }
        $parent = $next
    }
    return @($hits)
}

function Add-Unique {
    param($List, [string]$Value)
    if (-not $List.Contains($Value)) { [void]$List.Add($Value) }
}

function Get-PathRecord {
    param([string]$Path, [string[]]$AllowedSids)

    $unver = New-Object System.Collections.ArrayList
    $reasons = New-Object System.Collections.ArrayList
    $aces = New-Object System.Collections.ArrayList
    $rec = [ordered]@{
        path = $Path
        realpath = $Path
        exists = $false
        isDirectory = $false
        reparse = $false
        reparseDetail = [ordered]@{ isReparsePoint = $false; linkType = $null; linkTarget = $null; ancestorsWithReparse = @() }
        owner = [ordered]@{ name = $null; sid = $null; inAllowlist = $false }
        areAccessRulesProtected = $false
        effectiveAces = @()
        nonAllowlistAces = @()
        unknownAces = @()
        inheritedAceCount = 0
        hasInheritedWidePermissions = $false
        unverifiable = @()
        reasonCodes = @()
        safe = $false
    }

    try {
        $exists = [System.IO.Directory]::Exists($Path) -or [System.IO.File]::Exists($Path)
        $rec.exists = [bool]$exists
        if (-not $exists) {
            Add-Unique $reasons 'PATH_NOT_FOUND'
            if ([System.IO.Path]::IsPathRooted($Path)) {
                foreach ($a in @(Get-AncestorReparsePoints -FullPath $Path)) {
                    $rec.reparseDetail.ancestorsWithReparse += $a
                }
                if (@($rec.reparseDetail.ancestorsWithReparse).Count -gt 0) { Add-Unique $reasons 'ANCESTOR_REPARSE' }
            }
            [void]$unver.Add("path does not exist: $Path")
        } else {
            $item = Get-Item -LiteralPath $Path -Force
            $rec.realpath = $item.FullName
            $rec.isDirectory = [bool]$item.PSIsContainer
            $attr = [System.IO.File]::GetAttributes($Path)
            $isReparse = (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
            $rec.reparse = [bool]$isReparse
            $rec.reparseDetail.isReparsePoint = [bool]$isReparse
            if ($isReparse) {
                try { $rec.reparseDetail.linkType = $item.LinkType } catch { }
                try { $rec.reparseDetail.linkTarget = (@($item.Target) -join ';') } catch { }
            }
            $anc = @(Get-AncestorReparsePoints -FullPath $Path)
            $rec.reparseDetail.ancestorsWithReparse = @($anc)
            if ($isReparse) { Add-Unique $reasons 'REPARSE_POINT' }
            if ($anc.Count -gt 0) { Add-Unique $reasons 'ANCESTOR_REPARSE' }

            $acl = Get-Acl -LiteralPath $Path
            $rec.areAccessRulesProtected = [bool]$acl.AreAccessRulesProtected
            if (-not $rec.areAccessRulesProtected) { Add-Unique $reasons 'ACL_NOT_PROTECTED' }

            $ownerSid = $null
            try { $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value } catch { $ownerSid = $null }
            if ($ownerSid) {
                $rec.owner.sid = $ownerSid
                $ownerName = Get-SidName -Sid $ownerSid
                if ($ownerName) { $rec.owner.name = $ownerName } else { $rec.owner.name = $ownerSid }
                $rec.owner.inAllowlist = [bool]($AllowedSids -contains $ownerSid)
                if (-not $rec.owner.inAllowlist) { Add-Unique $reasons 'OWNER_NOT_IN_ALLOWLIST' }
            } else {
                [void]$unver.Add('owner SID could not be read')
                Add-Unique $reasons 'UNVERIFIABLE'
            }

            $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
            $hasDeny = $false
            foreach ($rule in $rules) {
                $sid = $rule.IdentityReference.Value
                $name = Get-SidName -Sid $sid
                $resolvable = [bool]($null -ne $name)
                if (-not $resolvable) { $name = $sid }
                $rights = $rule.FileSystemRights
                $mask = [int64]$rights -band $script:UnverifiableMask
                $ace = [ordered]@{
                    sid = $sid
                    name = $name
                    identityResolvable = $resolvable
                    type = $rule.AccessControlType.ToString()
                    rights = $rights.ToString()
                    rightsMask = ('0x{0:X8}' -f $mask)
                    inherited = [bool]$rule.IsInherited
                    inheritanceFlags = $rule.InheritanceFlags.ToString()
                    propagationFlags = $rule.PropagationFlags.ToString()
                    inAllowlist = [bool]($AllowedSids -contains $sid)
                }
                [void]$aces.Add($ace)
                if ($ace.type -ne 'Allow') { $hasDeny = $true }
            }
            $rec.effectiveAces = @($aces)
            $rec.nonAllowlistAces = @($aces | Where-Object { -not $_.inAllowlist })
            $rec.unknownAces = @($aces | Where-Object { -not $_.identityResolvable })
            $rec.inheritedAceCount = @($aces | Where-Object { $_.inherited }).Count
            $rec.hasInheritedWidePermissions = [bool](@($aces | Where-Object { $_.inherited -and (-not $_.inAllowlist -or -not $_.identityResolvable) }).Count -gt 0)

            if ($hasDeny) { Add-Unique $reasons 'NON_ALLOW_ACE_TYPE' }
            if ($rec.unknownAces.Count -gt 0) { Add-Unique $reasons 'UNKNOWN_ACE' }
            if ($rec.nonAllowlistAces.Count -gt 0) { Add-Unique $reasons 'NON_ALLOWLIST_ACE' }
            if ($rec.inheritedAceCount -gt 0) { Add-Unique $reasons 'INHERITED_ACE' }
            if ($rec.hasInheritedWidePermissions) { Add-Unique $reasons 'INHERITED_WIDE_PERMISSIONS' }
            if (@($aces).Count -eq 0) {
                [void]$unver.Add('DACL contains no ACE; access cannot be positively verified')
                Add-Unique $reasons 'UNVERIFIABLE'
            }
        }
    } catch {
        [void]$unver.Add('ACL read failed: ' + $_.Exception.Message)
        Add-Unique $reasons 'UNVERIFIABLE'
    }

    $rec.unverifiable = @($unver)
    $rec.reasonCodes = @($reasons)
    $rec.safe = [bool]($rec.exists -and @($reasons).Count -eq 0)
    return $rec
}

# ------------------------------- main -------------------------------
$final = $null
try {
    $normalized = [System.IO.Path]::GetFullPath($Root)
    if ($normalized.Length -gt 3) { $normalized = $normalized.TrimEnd('\') }
    $allow = Resolve-Allowlist -Raw $AllowedSid
    $allowedSids = @($allow.Resolved | ForEach-Object { $_.sid })

    $rootRec = Get-PathRecord -Path $normalized -AllowedSids $allowedSids

    $allReasons = New-Object System.Collections.ArrayList
    $allUnver = New-Object System.Collections.ArrayList
    foreach ($r in @($rootRec.reasonCodes)) { Add-Unique $allReasons $r }
    foreach ($u in @($rootRec.unverifiable)) { Add-Unique $allUnver ("root: " + $u) }

    if ($allow.Invalid.Count -gt 0) { Add-Unique $allReasons 'INVALID_ALLOWLIST_INPUT'; [void]$allUnver.Add('invalid allowlist token(s): ' + (@($allow.Invalid) -join ', ')) }
    if ($allowedSids.Count -eq 0) { Add-Unique $allReasons 'UNVERIFIABLE'; [void]$allUnver.Add('allowlist is empty after parsing') }

    $descendants = New-Object System.Collections.ArrayList
    $unsafe = New-Object System.Collections.ArrayList
    $queue = New-Object System.Collections.Queue
    if ($Recurse) { $queue.Enqueue($rootRec) }
    $overall = [bool]($rootRec.safe -and $allowedSids.Count -gt 0 -and $allow.Invalid.Count -eq 0)

    while ($queue.Count -gt 0) {
        $parent = $queue.Dequeue()
        if (-not $parent.exists -or -not $parent.isDirectory -or $parent.reparse) { continue }
        $children = $null
        try {
            $children = [System.IO.Directory]::GetFileSystemEntries($parent.path)
        } catch {
            Add-Unique $allReasons 'ENUMERATION_FAILED'
            [void]$allUnver.Add("cannot enumerate $($parent.path): $($_.Exception.Message)")
            $overall = $false
            continue
        }
        foreach ($childPath in $children) {
            $childRec = Get-PathRecord -Path $childPath -AllowedSids $allowedSids
            [void]$descendants.Add($childRec)
            foreach ($r in @($childRec.reasonCodes)) { Add-Unique $allReasons $r }
            foreach ($u in @($childRec.unverifiable)) { [void]$allUnver.Add("$($childRec.path): $u") }
            if (-not $childRec.safe) {
                $overall = $false
                [void]$unsafe.Add([ordered]@{ path = $childRec.path; reasonCodes = @($childRec.reasonCodes) })
            }
            if ($childRec.isDirectory -and -not $childRec.reparse) { $queue.Enqueue($childRec) }
        }
    }

    if (-not $rootRec.safe) { [void]$unsafe.Insert(0, [ordered]@{ path = $rootRec.path; reasonCodes = @($rootRec.reasonCodes) }) }
    if (-not $overall -and $allReasons.Count -eq 0) { Add-Unique $allReasons 'UNVERIFIABLE' }

    $final = [ordered]@{}
    foreach ($k in $rootRec.Keys) { $final[$k] = $rootRec[$k] }
    $final['probeVersion'] = $script:ProbeVersion
    $final['generatedAt'] = (Get-Date).ToString('o')
    $final['root'] = $normalized
    $final['recurse'] = [bool]$Recurse
    $final['allowlist'] = @($allow.Resolved)
    $final['allowlistInvalidInputs'] = @($allow.Invalid)
    $final['unverifiable'] = @($allUnver)
    $final['reasonCodes'] = @($allReasons)
    $final['rootSafe'] = [bool]$rootRec.safe
    $final['safe'] = [bool]($overall -and $allReasons.Count -eq 0 -and $allUnver.Count -eq 0)
    $final['checkedCount'] = 1 + $descendants.Count
    $final['descendants'] = @($descendants)
    $final['unsafeObjects'] = @($unsafe)
    $final['exitCode'] = if ($final['safe']) { 0 } else { 2 }
} catch {
    $errFinal = [ordered]@{
        probeVersion = $script:ProbeVersion
        generatedAt = (Get-Date).ToString('o')
        realpath = $null
        exists = $false
        isDirectory = $false
        reparse = $false
        owner = $null
        areAccessRulesProtected = $false
        effectiveAces = @()
        nonAllowlistAces = @()
        unknownAces = @()
        hasInheritedWidePermissions = $false
        unverifiable = @('probe failed: ' + $_.Exception.Message)
        reasonCodes = @('PROBE_ERROR')
        safe = $false
        error = $_.Exception.Message
        exitCode = 3
    }
    $jsonErr = ConvertTo-Json -InputObject $errFinal -Depth 12
    [Console]::Out.WriteLine($jsonErr)
    exit 3
}

$json = ConvertTo-Json -InputObject $final -Depth 14
[Console]::Out.WriteLine($json)
if ($final['safe']) { exit 0 } else { exit 2 }
