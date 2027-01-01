@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
title Yandex to SoundCloud - setup
echo Yandex to SoundCloud 3.0
echo This window can stay minimized while the application is open.
if exist ".venv\Scripts\python.exe" goto check
where py >nul 2>nul
if errorlevel 1 goto usepython
py -3 -m venv .venv
if errorlevel 1 goto error
goto check
:usepython
where python >nul 2>nul
if errorlevel 1 goto missing
python -m venv .venv
if errorlevel 1 goto error
:check
".venv\Scripts\python.exe" -c "import sys, tkinter; assert sys.version_info >= (3,10)" 
if errorlevel 1 goto error
".venv\Scripts\python.exe" -c "import playwright.sync_api" >nul 2>nul
if not errorlevel 1 goto launch
echo Installing Playwright dependency, please wait...
".venv\Scripts\python.exe" -m pip install --disable-pip-version-check "playwright>=1.50,<2"
if errorlevel 1 goto error
:launch
title Yandex to SoundCloud - application
".venv\Scripts\python.exe" -u app.py %*
if errorlevel 1 goto app_error
exit /b 0
:missing
echo Python 3.10 or later is required. Install it from https://www.python.org/downloads/windows/
echo Enable Add Python to PATH and Tcl/Tk during installation.
pause
exit /b 1
:error
echo Setup failed. Check the error above, your internet connection and Python.
echo If you moved an existing .venv from another directory, rename .venv and restart START.cmd.
pause
exit /b 1
:app_error
echo Application could not start. See the error above and app.log.
pause
exit /b 1
