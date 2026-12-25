@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
set "BILI_UPDATE_ROOT=%~dp0"
set "BILI_UPDATE_RUNNER=%TEMP%\bili-update-%RANDOM%-%RANDOM%.ps1"
copy /y "%BILI_UPDATE_ROOT%update.ps1" "%BILI_UPDATE_RUNNER%" >nul
if errorlevel 1 (
  echo 无法启动更新，请将安装包解压到可写入的文件夹后重试。
  pause
  exit /b 1
)
rem Parse the entire block before updating: this BAT may itself be replaced.
(
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%BILI_UPDATE_RUNNER%" -InstallDir "%BILI_UPDATE_ROOT%."
  if errorlevel 1 (
    del /q "%BILI_UPDATE_RUNNER%" >nul 2>nul
    pause
    exit /b 1
  )
  del /q "%BILI_UPDATE_RUNNER%" >nul 2>nul
  pause
  exit /b 0
)
