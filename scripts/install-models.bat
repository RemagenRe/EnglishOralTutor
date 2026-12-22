@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title English Oral Tutor - install models
rem Extract models-*.zip from this folder (and zips\) into %APPDATA%\english-oral-tutor\models

set "DST=%APPDATA%\english-oral-tutor\models"
set "SCRIPTDIR=%~dp0"
set "COUNT=0"
set "FAIL="

if not exist "%DST%" mkdir "%DST%"

set "TAR="
for %%T in (tar.exe) do if not "%%~$PATH:T"=="" set "TAR=%%~$PATH:T"
if not defined TAR if exist "%SystemRoot%\System32\tar.exe" set "TAR=%SystemRoot%\System32\tar.exe"

echo.
echo 模型安装目录: %DST%
echo 查找 models-*.zip ...
echo.

for %%D in ("%SCRIPTDIR%" "%SCRIPTDIR%zips") do (
  if exist "%%~D" (
    for %%Z in ("%%~D\models-*.zip") do (
      if exist "%%~fZ" call :extract "%%~fZ"
    )
  )
)

if "%COUNT%"=="0" (
  echo 没有找到 models-*.zip。
  echo 请把 Release 里的 models-*.zip 和本脚本放在同一个文件夹里，再双击运行。
  pause
  exit /b 1
)

echo.
if defined FAIL (
  echo 有 zip 解压失败，请看上面的提示：磁盘空间不足或压缩包不完整时重下一次。
)

set "MISSING="
for %%M in (qwen3-asr-0.6b-int8 kokoro-multi-lang-v1_0 vits-zh-hf-theresa whisper-tiny-lid) do (
  if not exist "%DST%\%%M" set "MISSING=!MISSING! %%M"
)
if defined MISSING (
  echo 还缺必需模型：!MISSING!
  echo 请下载对应的 models-*.zip 放到本脚本旁边，再运行一次。
) else (
  echo 必需模型已齐全（共解压 %COUNT% 个 zip）。
  echo 现在可以双击桌面的 EnglishOralTutor 快捷方式启动。
)
echo.
pause
exit /b 0

:extract
set "ZIP=%~1"
echo 正在解压 %~nx1 ...
if defined TAR (
  "%TAR%" -xf "%ZIP%" -C "%DST%"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%ZIP%' -DestinationPath '%DST%' -Force"
)
if errorlevel 1 (
  echo   失败: %~nx1
  set "FAIL=1"
) else (
  set /a COUNT+=1
)
exit /b 0
