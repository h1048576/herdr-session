param(
  [string]$LayoutName = "me",
  [string]$HerdrAppHome = (Join-Path $env:USERPROFILE ".config\herdr-app")
)

$ErrorActionPreference = "Stop"

$dstModDir = Join-Path $HerdrAppHome "mods\session-history"
$layoutPath = Join-Path $HerdrAppHome "layouts\$LayoutName.json"

if (Test-Path $layoutPath) {
  $backupDir = Join-Path $env:USERPROFILE (".config\herdr-app-backups\session-history-uninstall-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  Copy-Item -Path $layoutPath -Destination (Join-Path $backupDir "$LayoutName.json") -Force

  $layout = Get-Content -Path $layoutPath -Raw -Encoding UTF8 | ConvertFrom-Json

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
  if ($null -ne $sidebar -and $null -ne $sidebar.children) {
    $sidebar.children = @($sidebar.children | Where-Object { $_.id -ne "history" })
    $sidebarLists = Find-NodeById $sidebar "sidebar-lists"
    if ($null -ne $sidebarLists -and $null -ne $sidebarLists.children) {
      $restored = [System.Collections.ArrayList]@()
      foreach ($child in $sidebarLists.children) {
        if ($child.id -eq "history") { continue }
        if ($child.id -eq "agents-section") {
          $ag = Find-NodeById $child "agents"
          if ($null -ne $ag) {
            if ($child.size) { $ag.size = $child.size }
            [void]$restored.Add($ag)
          }
          continue
        }
        [void]$restored.Add($child)
      }
      $sidebarLists.children = $restored.ToArray()
    }
  }

  $workStack = Find-NodeById $layout "work-stack"
  if ($null -ne $workStack -and $null -ne $workStack.children) {
    $remaining = @($workStack.children | Where-Object { $_.id -ne "history-view" })
    if ($workStack.active -eq "history-view") {
      $workStack.active = "work-body"
    }
    if ($remaining.Count -eq 1 -and $remaining[0].id -eq "work-body") {
      $work = Find-NodeById $layout "work"
      if ($null -ne $work -and $null -ne $work.children) {
        $unwrapped = [System.Collections.ArrayList]@()
        foreach ($child in $work.children) {
          if ($child.id -eq "work-stack") {
            [void]$unwrapped.Add($remaining[0])
          } else {
            [void]$unwrapped.Add($child)
          }
        }
        $work.children = $unwrapped.ToArray()
      }
    } else {
      $workStack.children = $remaining
    }
  }

  $json = $layout | ConvertTo-Json -Depth 32
  [System.IO.File]::WriteAllText($layoutPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Removed history block from $layoutPath"
}

if (Test-Path $dstModDir) {
  Remove-Item -Path $dstModDir -Recurse -Force
  Write-Host "Removed $dstModDir"
}

$navMods = @("tabs-no-confirm", "spaces-no-confirm", "agents-fixed-title")
foreach ($modName in $navMods) {
  $modJs = Join-Path $HerdrAppHome "mods\$modName\main.js"
  if (-not (Test-Path $modJs)) { continue }
  $raw = [System.IO.File]::ReadAllText($modJs, [System.Text.Encoding]::UTF8)
  $eol = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }
  $lines = $raw -split "\r?\n"
  $outLines = [System.Collections.ArrayList]@()
  $changed = $false
  foreach ($line in $lines) {
    if ($line -match "// session-history-exit\s*$") {
      $changed = $true
      continue
    }
    if ($line -match '^(\s*)if \(\["kanban-view", "history-view"\]\.includes\(find\(layout\(\), "work-stack"\)\?\.active\)\) run\("layout\.select", \{ stack: "work-stack", child: "work-body" \}\); // herdr-kanban-exit\s*$') {
      $indent = $Matches[1]
      [void]$outLines.Add("${indent}if (find(layout(), `"work-stack`")?.active === `"kanban-view`") run(`"layout.select`", { stack: `"work-stack`", child: `"work-body`" }); // herdr-kanban-exit")
      $changed = $true
      continue
    }
    [void]$outLines.Add($line)
  }
  if ($changed) {
    [System.IO.File]::WriteAllText($modJs, ($outLines.ToArray() -join $eol), (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "Restored navigation hook: $modJs"
  }
}

$keysPath = Join-Path $HerdrAppHome "keys.json"
if (Test-Path $keysPath) {
  $keysObj = Get-Content -Path $keysPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($null -ne $keysObj.global) {
    $prop = $keysObj.global.PSObject.Properties["alt-h"]
    if ($null -ne $prop -and $prop.Value -eq "session-history.toggle-full") {
      $keysObj.global.PSObject.Properties.Remove("alt-h")
      $keysJson = $keysObj | ConvertTo-Json -Depth 16
      [System.IO.File]::WriteAllText($keysPath, $keysJson + "`n", (New-Object System.Text.UTF8Encoding($false)))
      Write-Host "Removed alt-h shortcut from $keysPath"
    }
  }
}
