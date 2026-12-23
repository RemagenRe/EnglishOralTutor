@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title English Oral Tutor - install models
rem Extract models-*.zip from this folder (and zips\) into %APPDATA%\english-oral-tutor\models.
rem Verifies SHA256 against SHA256SUMS.txt when present; exits non-zero on failure or missing required models.

set "DST=%APPDATA%\english-oral-tutor\models"
set "SCRIPTDIR=%~dp0"
set "SUMS="
if exist "%SCRIPTDIR%SHA256SUMS.txt" set "SUMS=%SCRIPTDIR%SHA256SUMS.txt"
set "COUNT=0"
set "FOUND=0"
set "FAIL="

if not exist "%DST%" mkdir "%DST%"

set "TAR="
for %%T in (tar.exe) do if not "%%~$PATH:T"=="" set "TAR=%%~$PATH:T"
if not defined TAR if exist "%SystemRoot%\System32\tar.exe" set "TAR=%SystemRoot%\System32\tar.exe"

echo.
echo 模型安装目录: %DST%
if defined SUMS (echo 校验清单: %SUMS%) else (echo 未找到 SHA256SUMS.txt，跳过哈希校验。)
echo 查找 models-*.zip ...
echo.

for %%D in ("%SCRIPTDIR%" "%SCRIPTDIR%zips") do (
  if exist "%%~D" (
    for %%Z in ("%%~D\models-*.zip") do (
      if exist "%%~fZ" call :extract "%%~fZ"
    )
  )
)

if "%FOUND%"=="0" (
  echo 没有找到 models-*.zip。
  echo 请把 Release 里的 models-*.zip 和本脚本放在同一个文件夹里，再双击运行。
  pause
  exit /b 1
)

echo.
if defined FAIL echo 有 zip 校验或解压失败，请看上面的提示；重新下载对应 zip 后再运行。

set "MISSING="
for %%M in (qwen3-asr-0.6b-int8 kokoro-multi-lang-v1_0 vits-zh-hf-theresa whisper-tiny-lid) do (
  if not exist "%DST%\%%M" set "MISSING=!MISSING! %%M"
)
if defined MISSING (
  echo 还缺必需模型：!MISSING!
  echo 请下载对应的 models-*.zip 放到本脚本旁边，再运行一次。
  echo.
  pause
  exit /b 1
)
if defined FAIL (
  echo.
  pause
  exit /b 1
)
echo 必需模型已齐全（共解压 %COUNT% 个 zip）。
echo 现在可以双击桌面的 EnglishOralTutor 快捷方式启动。
echo.
pause
exit /b 0


:extract
set "ZIP=%~1"
set "ZNAME=%~nx1"
set /a FOUND+=1
set "LOCALFAIL="
if defined SUMS (
  set "HASH="
  for /f "skip=1 tokens=1" %%H in ('certutil -hashfile "%ZIP%" SHA256 ^| findstr /r /v "CertUtil"') do if not defined HASH set "HASH=%%H"
  if not defined HASH (
    echo   校验失败: %~nx1（无法计算 SHA256）
    set "LOCALFAIL=1"
  ) else (
    findstr /i /c:"!HASH!  !ZNAME!" "!SUMS!" >nul
    if errorlevel 1 (
      echo   校验失败: %~nx1（与 SHA256SUMS.txt 不一致）
      set "LOCALFAIL=1"
    )
  )
)
if defined LOCALFAIL (
  echo   已跳过: %~nx1
  set "FAIL=1"
  exit /b 0
)
echo 正在解压 %~nx1 ...
if defined TAR (
  "%TAR%" -xf "%ZIP%" -C "%DST%"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%ZIP%' -DestinationPath '%DST%' -Force"
)
if errorlevel 1 (
  echo   解压失败: %~nx1
  set "FAIL=1"
) else (
  set /a COUNT+=1
)
exit /b 0
