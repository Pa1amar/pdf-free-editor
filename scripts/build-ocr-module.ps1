# Сборка модуля точного распознавания (PP-OCRv6 + ONNX Runtime + DirectML) в zip-архив для выпуска
# на GitHub. Заодно обновляет src-tauri\ocr-module.json: состав модуля и SHA-256 файлов, которые
# программа проверяет перед загрузкой. После этого программу нужно собрать заново.
#
# Запуск:
#   powershell -ExecutionPolicy Bypass -File scripts\build-ocr-module.ps1 -Models <папка> -NuGet <папка> -Version 1 [-Download]
#
# -Models  — папки с моделями из Hugging Face:
#              ppocrv6-medium-det          (PaddlePaddle/PP-OCRv6_medium_det_onnx)
#              ppocrv6-small-det           (PaddlePaddle/PP-OCRv6_small_det_onnx)
#              ppocrv6-medium-rec-cyrillic (metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx)
#              ppocrv6-tiny-rec-cyrillic   (metrika-labs/PP-OCRv6_tiny_rec_cyrillic_onnx)
# -NuGet   — пакеты microsoft.ml.onnxruntime.directml.1.24.4.nupkg и microsoft.ai.directml.1.15.4.nupkg;
#            с ключом -Download недостающие скачиваются с nuget.org (~215 МБ).
param(
  [Parameter(Mandatory)] [string] $Models,
  [Parameter(Mandatory)] [string] $NuGet,
  [Parameter(Mandatory)] [string] $Version,
  [switch] $Download
)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$root = Split-Path $PSScriptRoot -Parent
$utf8 = New-Object System.Text.UTF8Encoding $false

$packages = @(
  @{ Id = "microsoft.ml.onnxruntime.directml"; Ver = "1.24.4" },
  @{ Id = "microsoft.ai.directml"; Ver = "1.15.4" }
)
$repo = "https://github.com/Pa1amar/pdf-free-editor"
$name = "pdf-free-editor-ocr-$Version"
$url = "$repo/releases/download/ocr-module-$Version/$name.zip"

$out = Join-Path $root "release\ocr-module"
$stage = Join-Path $out $name
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force "$stage\LICENSES" | Out-Null

# ---------- ONNX Runtime и DirectML из пакетов NuGet

function Get-Package($p) {
  $file = Join-Path $NuGet "$($p.Id).$($p.Ver).nupkg"
  if (-not (Test-Path $file)) {
    if (-not $Download) { throw "Нет пакета $file. Положите его туда или запустите с ключом -Download." }
    New-Item -ItemType Directory -Force $NuGet | Out-Null
    $src = "https://api.nuget.org/v3-flatcontainer/$($p.Id)/$($p.Ver)/$($p.Id).$($p.Ver).nupkg"
    Write-Host "Скачиваю $src"
    Invoke-WebRequest -Uri $src -OutFile $file -UseBasicParsing
  }
  Write-Host "$(Split-Path $file -Leaf): SHA-512 $((Get-FileHash $file -Algorithm SHA512).Hash.ToLower())"
  return $file
}

# Извлечь из архива первый файл, путь которого подходит под шаблон (-like, без учёта регистра).
function Export-Entry($zipPath, $pattern, $dest, [switch] $Optional) {
  $zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    $entry = $zip.Entries | Where-Object { ($_.FullName -replace '\\', '/') -like $pattern } | Select-Object -First 1
    if (-not $entry) {
      if ($Optional) { return }
      $list = ($zip.Entries | ForEach-Object FullName) -join "`n  "
      throw "В $(Split-Path $zipPath -Leaf) нет $pattern. Есть:`n  $list"
    }
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $true)
  } finally { $zip.Dispose() }
}

$ort = Get-Package $packages[0]
$dml = Get-Package $packages[1]
Export-Entry $ort "runtimes/win-x64/native/onnxruntime.dll" "$stage\onnxruntime.dll"
Export-Entry $ort "LICENSE*" "$stage\LICENSES\onnxruntime-LICENSE.txt"
Export-Entry $ort "ThirdPartyNotices*" "$stage\LICENSES\onnxruntime-ThirdPartyNotices.txt"
Export-Entry $ort "Privacy*" "$stage\LICENSES\onnxruntime-Privacy.md" -Optional
Export-Entry $dml "bin/x64-win/DirectML.dll" "$stage\DirectML.dll"
Export-Entry $dml "LICENSE*" "$stage\LICENSES\DirectML-LICENSE.txt"
Export-Entry $dml "ThirdPartyNotices*" "$stage\LICENSES\DirectML-ThirdPartyNotices.txt" -Optional

foreach ($dll in "onnxruntime.dll", "DirectML.dll") {
  $s = Get-AuthenticodeSignature "$stage\$dll"
  if ($s.Status -ne "Valid" -or $s.SignerCertificate.Subject -notmatch "O=Microsoft Corporation") {
    throw "$dll не подписан Microsoft: $($s.Status) $($s.SignerCertificate.Subject)"
  }
}

# ---------- модели

$modelFiles = [ordered]@{
  "det-medium.onnx" = "ppocrv6-medium-det\inference.onnx"
  "det-small.onnx"  = "ppocrv6-small-det\inference.onnx"
  "rec-medium.onnx" = "ppocrv6-medium-rec-cyrillic\inference.onnx"
  "rec-tiny.onnx"   = "ppocrv6-tiny-rec-cyrillic\inference.onnx"
}
foreach ($k in $modelFiles.Keys) { Copy-Item (Join-Path $Models $modelFiles[$k]) "$stage\$k" }
# Эталонная страница для самопроверки видеокарты: синтетический счёт из тестов программы.
Copy-Item (Join-Path $root "tests\fixtures\scan-invoice.jpg") "$stage\selftest.jpg"
Copy-Item (Join-Path $Models "ppocrv6-medium-rec-cyrillic\LICENSE") "$stage\LICENSES\PP-OCRv6-LICENSE.txt"
Copy-Item (Join-Path $Models "ppocrv6-medium-rec-cyrillic\NOTICE") "$stage\LICENSES\PP-OCRv6-cyrillic-NOTICE.txt"

# Словарь распознавателя: список PostProcess.character_dict из inference.yml, по символу в строке.
function Read-Dictionary($yml) {
  $chars = New-Object System.Collections.Generic.List[string]
  $inside = $false
  foreach ($line in [System.IO.File]::ReadAllLines($yml, $utf8)) {
    if ($line -match '^\s*character_dict:\s*$') { $inside = $true; continue }
    if (-not $inside) { continue }
    if ($line -notmatch '^\s*- (.*)$') { break }
    $v = $Matches[1]
    if ($v.Length -ge 2 -and $v.StartsWith("'") -and $v.EndsWith("'")) { $v = $v.Substring(1, $v.Length - 2).Replace("''", "'") }
    elseif ($v.Length -ge 2 -and $v.StartsWith('"') -and $v.EndsWith('"')) { $v = $v.Substring(1, $v.Length - 2).Replace('\"', '"').Replace('\\', '\') }
    $chars.Add($v)
  }
  return $chars
}
$dict = Read-Dictionary (Join-Path $Models "ppocrv6-medium-rec-cyrillic\inference.yml")
$tiny = Read-Dictionary (Join-Path $Models "ppocrv6-tiny-rec-cyrillic\inference.yml")
if (($dict -join "`n") -ne ($tiny -join "`n")) { throw "Словари точного и быстрого распознавателей различаются." }
# Один символ — одна или две (суррогатная пара: кириллица за пределами BMP) единицы UTF-16.
if ($dict | Where-Object { -not ($_.Length -eq 1 -or ($_.Length -eq 2 -and [char]::IsSurrogatePair($_, 0))) }) {
  throw "В словаре есть записи длиннее одного символа."
}
[System.IO.File]::WriteAllText("$stage\chars.txt", (($dict -join "`n") + "`n"), $utf8)
Write-Host "Словарь: $($dict.Count) символов"

# ---------- описание, состав и архив

$readme = @"
Модуль точного распознавания для PDF Free Editor $repo

Установка (любой способ):
  * в программе: «Распознать» → «Установить из файла…» и выбрать этот архив;
  * распаковать файлы в папку ocr рядом с pdf-free-editor.exe;
  * для всех пользователей компьютера — в %ProgramData%\PDF Free Editor\ocr;
  * для одного пользователя — в %LOCALAPPDATA%\PDF Free Editor\ocr.
Программа проверяет SHA-256 каждого файла и не загрузит изменённые файлы.

Состав (лицензии — в папке LICENSES):
  onnxruntime.dll   ONNX Runtime 1.24.4 с DirectML, Microsoft, лицензия MIT (NuGet Microsoft.ML.OnnxRuntime.DirectML)
  DirectML.dll      DirectML 1.15.4, Microsoft, лицензия DirectML (NuGet Microsoft.AI.DirectML)
  det-medium.onnx   PP-OCRv6 medium det, PaddlePaddle, Apache 2.0 (huggingface.co/PaddlePaddle/PP-OCRv6_medium_det_onnx)
  det-small.onnx    PP-OCRv6 small det, PaddlePaddle, Apache 2.0 (huggingface.co/PaddlePaddle/PP-OCRv6_small_det_onnx)
  rec-medium.onnx   PP-OCRv6 medium rec cyrillic, Metrika Labs, Apache 2.0 (huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx)
  rec-tiny.onnx     PP-OCRv6 tiny rec cyrillic, Metrika Labs, Apache 2.0 (huggingface.co/metrika-labs/PP-OCRv6_tiny_rec_cyrillic_onnx)
  chars.txt         словарь распознавателей из их inference.yml
  selftest.jpg      эталонная страница для проверки видеокарты (синтетический счёт)
"@
[System.IO.File]::WriteAllText("$stage\README.txt", $readme.Replace("`n", "`r`n"), $utf8)

$order = "onnxruntime.dll", "DirectML.dll", "det-medium.onnx", "det-small.onnx", "rec-medium.onnx", "rec-tiny.onnx", "selftest.jpg", "chars.txt"
$entries = foreach ($f in $order) {
  $item = Get-Item "$stage\$f"
  '    { "name": "' + $f + '", "size": ' + $item.Length + ', "sha256": "' + (Get-FileHash $item.FullName -Algorithm SHA256).Hash.ToLower() + '" }'
}
$filesJson = $entries -join ",`n"
[System.IO.File]::WriteAllText("$stage\manifest.json", "{`n  `"version`": `"$Version`",`n  `"files`": [`n$filesJson`n  ]`n}`n", $utf8)

$zipPath = Join-Path $out "$name.zip"
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
# Имена записей — через «/»: ZipFile.CreateFromDirectory в Windows PowerShell пишет «\», а это против формата zip.
$stream = [System.IO.File]::Open($zipPath, [System.IO.FileMode]::CreateNew)
$archive = New-Object System.IO.Compression.ZipArchive($stream, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  Get-ChildItem $stage -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($stage.Length + 1).Replace('\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally { $archive.Dispose(); $stream.Dispose() }
$zipSize = (Get-Item $zipPath).Length
$zipHash = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLower()
Set-Content -Path "$zipPath.sha256" -Value "$zipHash  $name.zip" -Encoding ASCII

$json = "{`n  `"version`": `"$Version`",`n  `"url`": `"$url`",`n  `"zip_size`": $zipSize,`n  `"files`": [`n$filesJson`n  ]`n}`n"
[System.IO.File]::WriteAllText((Join-Path $root "src-tauri\ocr-module.json"), $json, $utf8)

Write-Host "Готово: $zipPath ($([math]::Round($zipSize / 1MB)) МБ)"
Write-Host "SHA-256: $zipHash"
Write-Host "Выпуск: тег ocr-module-$Version, файл $name.zip. Обновлён src-tauri\ocr-module.json — соберите программу заново."
