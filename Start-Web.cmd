@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "TEMP=%CD%\work\tmp"
set "TMP=%TEMP%"
set "TMPDIR=%TEMP%"
"%CD%\.venv\Scripts\python.exe" -I -B -X utf8 "%CD%\web\app.py"
if errorlevel 1 pause
endlocal
