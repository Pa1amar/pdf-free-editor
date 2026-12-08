# Сборка релиза: .exe без путей сборочной машины (имени пользователя и папки проекта)
# и файл лицензий сторонних компонентов. Результат — в папке release\.
# Запуск: powershell -ExecutionPolicy Bypass -File scripts\release.ps1
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content "$root\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version

# Пути к исходникам библиотек попадают в .exe (сообщения об ошибках) — подменяем их нейтральными.
$sep = [char]0x1f
$env:CARGO_ENCODED_RUSTFLAGS = "--remap-path-prefix=$env:USERPROFILE=~$sep--remap-path-prefix=$root=."

Push-Location $root
try {
  npm run tauri build -- --no-bundle
  if ($LASTEXITCODE -ne 0) { throw "Сборка не удалась." }

  $out = Join-Path $root "release"
  New-Item -ItemType Directory -Force $out | Out-Null
  $exe = Join-Path $out "pdf-free-reader-$version-x64.exe"
  Copy-Item "$root\src-tauri\target\release\pdf-free-reader.exe" $exe -Force

  node "$root\scripts\third-party-licenses.mjs" (Join-Path $out "THIRD_PARTY_LICENSES.txt")
  if ($LASTEXITCODE -ne 0) { throw "Не удалось собрать список лицензий." }

  $hash = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower()
  Set-Content -Path "$exe.sha256" -Value "$hash  $(Split-Path $exe -Leaf)" -Encoding ASCII
  Write-Host "Готово: $exe"
  Write-Host "SHA-256: $hash"
} finally {
  Remove-Item Env:CARGO_ENCODED_RUSTFLAGS -ErrorAction SilentlyContinue
  Pop-Location
}
