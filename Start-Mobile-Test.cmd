@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "TEMP=%CD%\work\tmp"
set "TMP=%TEMP%"
set "TMPDIR=%TEMP%"
"%CD%\.venv\Scripts\python.exe" -I -B -X utf8 "%CD%\web\mobile.py" --dev
if errorlevel 1 pause
endlocal
