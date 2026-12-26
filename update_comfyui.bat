@echo off
setlocal
title Update ComfyUI (with backup)
rem  ======================================================================
rem   update_comfyui.bat - updates ComfyUI and makes a backup first.
rem   Double-click it, or drag your ComfyUI folder onto it.
rem
rem   Works with a ComfyUI that has its own venv and with the portable
rem   build. Not for ComfyUI Desktop, which updates itself. Needs Git.
rem   The backup holds everything except models, output, input and temp.
rem  ======================================================================
set "TAG=v0.50.0"
set "APP=%~1"

echo.
echo   UPDATE COMFYUI - with a backup you can go back to
echo.
if defined APP goto check
echo   Where is ComfyUI? The folder that has main.py in it, for example
echo   D:\ComfyUI  or  D:\ComfyUI_windows_portable
echo   You can also drag the folder into this window. Then press Enter.
echo.
set /p "APP=  Folder: "

:check
if not defined APP goto nofolder
set "APP=%APP:"=%"
if not defined APP goto nofolder
for %%I in ("%APP%\.") do set "APP=%%~fI"
if not exist "%APP%\main.py" if exist "%APP%\ComfyUI\main.py" set "APP=%APP%\ComfyUI"
if not exist "%APP%\main.py" goto nofolder
if not exist "%APP%\comfy\" goto nofolder

rem  ROOT = what is backed up, ENV = the folder with Python and its packages
set "ROOT=%APP%"
set "ENV="
if exist "%APP%\venv\Scripts\python.exe" set "ENV=venv"
if not defined ENV if exist "%APP%\.venv\Scripts\python.exe" set "ENV=.venv"
if defined ENV set "PY=%APP%\%ENV%\Scripts\python.exe"
if defined ENV goto found
for %%I in ("%APP%\..") do set "ROOT=%%~fI"
if exist "%ROOT%\python_embeded\python.exe" set "ENV=python_embeded"
if defined ENV set "PY=%ROOT%\python_embeded\python.exe"
if defined ENV goto found
echo.
echo   No Python was found for this ComfyUI (venv, .venv or python_embeded).
echo   Please update it the way you installed it.
goto failed

:found
set "BACKUP=%ROOT%_backup"
set "BAPP=%BACKUP%"
for %%I in ("%APP%") do if "%ENV%"=="python_embeded" set "BAPP=%BACKUP%\%%~nxI"
echo.
echo   ComfyUI:  %APP%
echo   Backup:   %BACKUP%
if exist "%BACKUP%\backup_complete.txt" echo             a backup is already there
echo.
echo   1 = Update (makes the backup first)
echo   2 = Go back to the backup
echo   3 = Quit
echo.
set "MODE=update"
choice /c 123 /n /m "  Press 1, 2 or 3: "
if errorlevel 3 goto end
if errorlevel 2 set "MODE=restore"

netstat -ano | findstr /c:":8188 " | findstr /c:"LISTENING" >nul
if not errorlevel 1 echo.
if not errorlevel 1 echo   ComfyUI is still running. Close UnstableAI and ComfyUI, then start this again.& goto failed
if "%MODE%"=="restore" goto restore

where git >nul 2>nul
if errorlevel 1 echo   Git is not installed. Run:  winget install Git.Git   then start this again.& goto failed

echo.
echo   Which version? Press Enter for %TAG%, or type another one, like v0.51.0
set /p "TAG=  Version: "

if not exist "%BACKUP%\backup_complete.txt" goto backup
echo.
echo   There is a backup from an earlier update.
echo   1 = Replace it with ComfyUI as it is now (it works fine at the moment)
echo   2 = Keep the old one (the last update did not work out)
echo.
choice /c 12 /n /m "  Press 1 or 2: "
if errorlevel 2 goto getnew

:backup
echo.
echo [1/3] Backup. This can take minutes...
if exist "%BACKUP%\backup_complete.txt" del /q "%BACKUP%\backup_complete.txt"
robocopy "%ROOT%" "%BACKUP%" /MIR /XJ /XD "%APP%\models" "%APP%\output" "%APP%\input" "%APP%\temp" /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
if errorlevel 8 echo   The backup failed, is the disk full? Nothing in ComfyUI was changed.& goto failed
echo ok> "%BACKUP%\backup_complete.txt"
echo       Saved.

:getnew
echo.
echo [2/3] Getting ComfyUI %TAG%...
cd /d "%APP%"
if not exist "main.py" goto failed
if exist ".git" goto fetch
git init
if errorlevel 1 goto failed
:fetch
git remote get-url origin >nul 2>nul
if errorlevel 1 git remote add origin https://github.com/comfyanonymous/ComfyUI.git
git fetch --depth 1 origin tag %TAG%
if errorlevel 1 echo   The download failed. Is the version right? ComfyUI's files were not changed.& goto failed
git checkout -f %TAG%
if errorlevel 1 echo   Replacing the files failed. Start this again and press 2 to go back.& goto failed

echo.
echo [3/3] Python packages...
"%PY%" -m pip install -r requirements.txt
if errorlevel 1 echo   Installing the packages failed. Start this again and press 2 to go back.& goto failed
echo.
echo   Done. ComfyUI is now %TAG%. Start UnstableAI and try it.
echo   Something broken? Start this again and press 2: the old ComfyUI comes back.
echo   All fine? Then you can delete %BACKUP%
goto end

:restore
if not exist "%BACKUP%\backup_complete.txt" echo   There is no complete backup in %BACKUP%& goto failed
echo.
echo   Putting the backup back. Models and pictures stay as they are...
robocopy "%BACKUP%" "%ROOT%" /E /XJ /XD "%BACKUP%\%ENV%" /XF backup_complete.txt /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
if errorlevel 8 echo   Copying failed. Close programs that use ComfyUI and try again.& goto failed
robocopy "%BACKUP%\%ENV%" "%ROOT%\%ENV%" /MIR /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
if errorlevel 8 echo   Copying the Python packages failed. Try again.& goto failed
rem  a ComfyUI that was no git folder before becomes none again
if not exist "%BAPP%\.git" if exist "%APP%\.git" rmdir /s /q "%APP%\.git"
echo.
echo   Done. The old ComfyUI is back.
goto end

:nofolder
echo.
echo   ComfyUI was not found there. Choose the folder that has main.py in it.
:failed
echo.
echo   Stopped.
:end
echo.
pause
