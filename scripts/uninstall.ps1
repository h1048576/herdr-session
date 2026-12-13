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
    $json = $layout | ConvertTo-Json -Depth 32
    [System.IO.File]::WriteAllText($layoutPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "Removed history block from $layoutPath"
  }
}

if (Test-Path $dstModDir) {
  Remove-Item -Path $dstModDir -Recurse -Force
  Write-Host "Removed $dstModDir"
}
