param(
  [string]$LayoutName = "me",
  [string]$HerdrAppHome = (Join-Path $env:USERPROFILE ".config\herdr-app")
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$srcModDir = Join-Path $repoRoot "mods\session-history"
$dstModDir = Join-Path $HerdrAppHome "mods\session-history"
$layoutPath = Join-Path $HerdrAppHome "layouts\$LayoutName.json"
$statePath = Join-Path $HerdrAppHome "layouts\.state\$LayoutName.json"

if (-not (Test-Path $srcModDir)) {
  throw "Source mod folder not found: $srcModDir"
}

if (-not (Test-Path $HerdrAppHome)) {
  throw "Herdr app home not found: $HerdrAppHome"
}

# 1. Sync mod files
New-Item -ItemType Directory -Force -Path $dstModDir | Out-Null
Get-ChildItem -Path $srcModDir -File | ForEach-Object {
  Copy-Item -Path $_.FullName -Destination (Join-Path $dstModDir $_.Name) -Force
}
Write-Host "Copied mod to $dstModDir"

# 2. Patch layout JSON (idempotent, with backup)
if (Test-Path $layoutPath) {
  $backupDir = Join-Path $env:USERPROFILE (".config\herdr-app-backups\session-history-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  Copy-Item -Path $layoutPath -Destination (Join-Path $backupDir "$LayoutName.json") -Force
  Write-Host "Backed up $layoutPath to $backupDir"

  $layout = Get-Content -Path $layoutPath -Raw -Encoding UTF8 | ConvertFrom-Json

  # Read saved click weights if present so Spaces / Agents split stays unchanged
  $savedSpacesWeight = $null
  $savedAgentsWeight = $null
  if (Test-Path $statePath) {
    try {
      $state = Get-Content -Path $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($state.nodes.spaces.size.weight) { $savedSpacesWeight = [double]$state.nodes.spaces.size.weight }
      if ($state.nodes.'agents-section'.size.weight) {
        $savedAgentsWeight = [double]$state.nodes.'agents-section'.size.weight
      } elseif ($state.nodes.agents.size.weight) {
        $savedAgentsWeight = [double]$state.nodes.agents.size.weight
      }
    } catch {}
  }

  function Find-NodeById($node, $targetId) {
    if ($null -eq $node) { return $null }
    if ($node.id -eq $targetId) { return $node }
    if ($node.children) {
      foreach ($child in $node.children) {
        $found = Find-NodeById $child $targetId
        if ($null -ne $found) { return $found }
      }
    }
    return $null
  }

  $sidebar = Find-NodeById $layout "sidebar"
  if ($null -eq $sidebar -or $null -eq $sidebar.children) {
    throw "Could not find sidebar node in $layoutPath"
  }

  $historyNode = [ordered]@{
    id = "history"
    type = "block"
    content = [ordered]@{
      mod = "session-history"
    }
    size = [ordered]@{
      px = 37
    }
  }

  # Remove any legacy top-level history node directly under sidebar
  $sidebar.children = @($sidebar.children | Where-Object { $_.id -ne "history" })

  # Put history inside agents-section (sharing the Agents column) so expanding History
  # only claims space from below Agents and never shifts Spaces/Tasks/Agents upward.
  $sidebarLists = Find-NodeById $sidebar "sidebar-lists"
  if ($null -ne $sidebarLists -and $null -ne $sidebarLists.children) {
    $newListChildren = [System.Collections.ArrayList]@()
    $placed = $false

    foreach ($child in $sidebarLists.children) {
      if ($child.id -eq "spaces" -and $null -ne $savedSpacesWeight) {
        $child.size = [ordered]@{ weight = [Math]::Round($savedSpacesWeight, 4) }
        [void]$newListChildren.Add($child)
        continue
      }

      if ($child.id -eq "agents-section") {
        $existingAgents = Find-NodeById $child "agents"
        if ($null -eq $existingAgents) {
          $existingAgents = [ordered]@{
            id = "agents"
            type = "block"
            content = [ordered]@{ mod = "agents-fixed-title" }
            size = [ordered]@{ weight = 1 }
            min = 90
          }
        } else {
          $existingAgents.size = [ordered]@{ weight = 1 }
        }
        $sectionWeight = if ($null -ne $savedAgentsWeight) { [Math]::Round($savedAgentsWeight, 4) } elseif ($child.size.weight) { $child.size.weight } else { 1 }
        $section = [ordered]@{
          id = "agents-section"
          type = "column"
          children = @($existingAgents, $historyNode)
          size = [ordered]@{ weight = $sectionWeight }
          min = 127
          resizable = $false
        }
        [void]$newListChildren.Add($section)
        $placed = $true
        continue
      }

      if ($child.id -eq "agents") {
        $sectionWeight = if ($null -ne $savedAgentsWeight) { [Math]::Round($savedAgentsWeight, 4) } elseif ($child.size.weight) { $child.size.weight } else { 1 }
        $child.size = [ordered]@{ weight = 1 }
        $section = [ordered]@{
          id = "agents-section"
          type = "column"
          children = @($child, $historyNode)
          size = [ordered]@{ weight = $sectionWeight }
          min = 127
          resizable = $false
        }
        [void]$newListChildren.Add($section)
        $placed = $true
        continue
      }

      [void]$newListChildren.Add($child)
    }

    if (-not $placed) {
      [void]$newListChildren.Add($historyNode)
    }

    $sidebarLists.children = $newListChildren.ToArray()
  } else {
    # Fallback for layouts without sidebar-lists: insert before sidebar-footer
    $children = [System.Collections.ArrayList]@()
    $inserted = $false
    foreach ($child in $sidebar.children) {
      if ($child.id -eq "sidebar-footer" -and -not $inserted) {
        [void]$children.Add($historyNode)
        $inserted = $true
      }
      [void]$children.Add($child)
    }
    if (-not $inserted) { [void]$children.Add($historyNode) }
    $sidebar.children = $children.ToArray()
  }

  $json = $layout | ConvertTo-Json -Depth 32
  [System.IO.File]::WriteAllText($layoutPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Updated layout: $layoutPath"
} else {
  Write-Warning "Layout file not found: $layoutPath (skipped layout patch)"
}

# 3. Validate mod with herdr-app check
$herdrExe = Join-Path $env:LOCALAPPDATA "Programs\herdr-app\herdr-app.exe"
if (-not (Test-Path $herdrExe)) {
  $cmd = Get-Command herdr-app -ErrorAction SilentlyContinue
  if ($cmd) { $herdrExe = $cmd.Source }
}

if ($herdrExe -and (Test-Path $herdrExe)) {
  Write-Host "Running herdr-app check..."
  $outFile = [System.IO.Path]::GetTempFileName()
  $errFile = [System.IO.Path]::GetTempFileName()
  try {
    $proc = Start-Process -FilePath $herdrExe -ArgumentList @("check", $dstModDir) -Wait -PassThru -NoNewWindow -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    $stdout = Get-Content -Path $outFile -Raw -ErrorAction SilentlyContinue
    $stderr = Get-Content -Path $errFile -Raw -ErrorAction SilentlyContinue
    if ($stdout) { Write-Host $stdout.TrimEnd() }
    if ($stderr) { Write-Host $stderr.TrimEnd() }
    if ($proc.ExitCode -ne 0) {
      throw "herdr-app check failed with exit code $($proc.ExitCode)"
    }
    Write-Host "herdr-app check passed."
  } finally {
    Remove-Item -Path $outFile, $errFile -Force -ErrorAction SilentlyContinue
  }
} else {
  Write-Warning "herdr-app executable not found; skipped check."
}
