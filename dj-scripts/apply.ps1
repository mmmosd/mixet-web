# mixet → rekordbox on Windows. Started by "mixet 적용 (Windows).bat" next to the tracks (this file is in
# the hidden .mixet folder). The same steps as apply.pl on Mac:
#  1. The tracks are copied to Music\mixet\<playlist> (unless they already are in the Music folder), so
#     rekordbox keeps finding them after the download is cleaned up.
#  2. The playlist joins Music\mixet\rekordbox.xml: one file for all mixet playlists, which rekordbox is
#     pointed at once (its path goes to the clipboard), with each track's hot and memory cues and loops.
#  3. A dialog says what to click in rekordbox (the one-time setup the first time) and opens rekordbox.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$utf8 = New-Object Text.UTF8Encoding $false
$manifest = [IO.File]::ReadAllText((Join-Path $here 'manifest.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
# The Music folder (MIXET_MUSIC_DIR overrides it, for testing; MIXET_NO_DIALOG skips the dialog).
$musicDir = if ($env:MIXET_MUSIC_DIR) { $env:MIXET_MUSIC_DIR } else { [Environment]::GetFolderPath('MyMusic') }
$home2 = Join-Path $musicDir 'mixet'
$data = Join-Path $home2 '.mixet'
New-Item -ItemType Directory -Force -Path $data | Out-Null
try { (Get-Item -LiteralPath $data -Force).Attributes = 'Directory, Hidden' } catch { }
Add-Type -AssemblyName System.Windows.Forms

function Info([string]$text) { Write-Host ('  ' + $text) }
# Starts the newest installed rekordbox (Program Files\Pioneer\rekordbox x.y.z\rekordbox.exe).
function Start-Rekordbox {
  if (Get-Process -Name 'rekordbox' -ErrorAction SilentlyContinue) { return $true }
  foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if (-not $base -or -not (Test-Path -LiteralPath (Join-Path $base 'Pioneer'))) { continue }
    $exe = Get-ChildItem -Path (Join-Path $base 'Pioneer') -Recurse -Depth 2 -Filter 'rekordbox.exe' -File -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
    if ($exe) { Start-Process -FilePath $exe.FullName; return $true }
  }
  return $false
}

# ---------- 1. Tracks ----------
Write-Host ('mixet → rekordbox: ' + $manifest.playlist)
$musicFull = [IO.Path]::GetFullPath($musicDir).TrimEnd('\') + '\'
if (([IO.Path]::GetFullPath($root) + '\').StartsWith($musicFull, [StringComparison]::OrdinalIgnoreCase)) {
  $library = $root
} else {
  $library = Join-Path $home2 $manifest.folder
  New-Item -ItemType Directory -Force -Path $library | Out-Null
  $n = 0
  foreach ($track in $manifest.tracks) {
    Copy-Item -LiteralPath (Join-Path $root $track.file) -Destination (Join-Path $library $track.file) -Force
    $n += 1
    Write-Progress -Activity '곡 복사' -Status $track.name -PercentComplete ([int](100 * $n / $manifest.tracks.Count))
  }
  Write-Progress -Activity '곡 복사' -Completed
}
Info ('곡: ' + $library)

# ---------- 2. rekordbox.xml ----------
$fragments = Join-Path $data 'rekordbox'
New-Item -ItemType Directory -Force -Path $fragments | Out-Null
$segments = ($library -replace '\\', '/') -split '/' | Where-Object { $_ -ne '' } | ForEach-Object { if ($_ -match '^[A-Za-z]:$') { $_ } else { [uri]::EscapeDataString($_) } }
$folderUrl = 'file://localhost/' + ($segments -join '/')
$fragment = [IO.File]::ReadAllText((Join-Path $here 'rekordbox-tracks.xml'), [Text.Encoding]::UTF8).Replace('__MIXET_DIR__', $folderUrl)
[IO.File]::WriteAllText((Join-Path $fragments ($manifest.folder + '.xml')), $fragment, $utf8)
# Every mixet playlist into one rekordbox.xml (a track in several playlists is one collection entry).
$ids = @{}
$collection = New-Object System.Text.StringBuilder
$nodes = New-Object System.Text.StringBuilder
$playlists = 0
foreach ($file in Get-ChildItem -Path $fragments -Filter '*.xml' -File | Sort-Object Name) {
  $text = [IO.File]::ReadAllText($file.FullName, [Text.Encoding]::UTF8)
  $name = ([regex]::Match($text, '^PLAYLIST\t(.*)$', 'Multiline')).Groups[1].Value.TrimEnd("`r")
  $keys = New-Object System.Collections.ArrayList
  foreach ($match in [regex]::Matches($text, '(?s)<TRACK TrackID="__ID__".*?</TRACK>')) {
    $location = [regex]::Match($match.Value, 'Location="([^"]*)"').Groups[1].Value
    if (-not $ids.ContainsKey($location)) {
      $ids[$location] = $ids.Count + 1
      [void]$collection.Append('    ').Append($match.Value.Replace('TrackID="__ID__"', 'TrackID="' + $ids[$location] + '"')).Append("`n")
    }
    [void]$keys.Add($ids[$location])
  }
  [void]$nodes.Append('      <NODE Name="' + $name + '" Type="1" KeyType="0" Entries="' + $keys.Count + '">' + "`n")
  foreach ($key in $keys) { [void]$nodes.Append('        <TRACK Key="' + $key + '"/>' + "`n") }
  [void]$nodes.Append("      </NODE>`n")
  $playlists += 1
}
$xml = '<?xml version="1.0" encoding="UTF-8"?>' + "`n" + '<DJ_PLAYLISTS Version="1.0.0">' + "`n" + '  <PRODUCT Name="mixet" Version="1.0" Company="mixet"/>' + "`n" +
  '  <COLLECTION Entries="' + $ids.Count + '">' + "`n" + $collection.ToString() + "  </COLLECTION>`n  <PLAYLISTS>`n" +
  '    <NODE Type="0" Name="ROOT" Count="' + $playlists + '">' + "`n" + $nodes.ToString() + "    </NODE>`n  </PLAYLISTS>`n</DJ_PLAYLISTS>`n"
$xmlPath = Join-Path $home2 'rekordbox.xml'
[IO.File]::WriteAllText($xmlPath, $xml, $utf8)
if (-not $env:MIXET_NO_DIALOG) { try { Set-Clipboard -Value $xmlPath } catch { } }
Info ('rekordbox.xml: ' + $xmlPath)

# ---------- 3. What to do in rekordbox ----------
$setupMark = Join-Path $data 'rekordbox-setup'
$import = '왼쪽 목록의 "rekordbox xml" 옆 새로 고침(↻) → 재생 목록 → "' + $manifest.playlist + '" 오른쪽 클릭 → "컬렉션으로 가져오기".' + "`n" +
  '이미 있는 곡이면 "덮어쓰기"를 고르세요. 핫 큐와 메모리 큐가 같은 위치에 들어가고, 루프 구간도 함께 적용됩니다.'
if (-not (Test-Path -LiteralPath $setupMark)) {
  $message = '곡 ' + $manifest.tracks.Count + '개와 재생 목록을 준비했습니다.' + "`n`n" +
    '[처음 한 번만] rekordbox에서:' + "`n" +
    '1. 환경설정 → 고급 → 데이터베이스 → rekordbox xml의 "Imported Library" 칸에 Ctrl+V' + "`n" +
    '   (경로가 복사돼 있습니다: ' + $xmlPath + ')' + "`n" +
    '2. 환경설정 → 보기 → 레이아웃에서 "rekordbox xml"을 켭니다.' + "`n`n" +
    '그다음 (매번): ' + $import + "`n`n" + 'rekordbox를 열까요?'
} else {
  $message = '"' + $manifest.playlist + '" 재생 목록을 추가했습니다 (곡 ' + $manifest.tracks.Count + '개).' + "`n`n" + $import + "`n`n" + 'rekordbox를 열까요?'
}
[IO.File]::WriteAllText($setupMark, (Get-Date).ToString('s'), $utf8)
Write-Host ''
Write-Host $message
if ($env:MIXET_NO_DIALOG) { exit 0 }
$answer = [System.Windows.Forms.MessageBox]::Show($message, 'mixet → rekordbox', 'YesNo', 'Information')
if ($answer -eq 'Yes' -and -not (Start-Rekordbox)) {
  [void][System.Windows.Forms.MessageBox]::Show('rekordbox를 찾지 못했습니다. 직접 열어 주세요.', 'mixet → rekordbox', 'OK', 'Warning')
}
