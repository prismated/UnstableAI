@echo off
setlocal EnableExtensions EnableDelayedExpansion
title Update ComfyUI
rem ============================================================================================
rem  Updates ComfyUI to the newest version, then its Python packages (the frontend among them).
rem  - git copy on a branch (master):   git pull
rem  - git copy on a release tag:       moves to the newest release tag
rem  - no git / not a git copy:          downloads the newest release from GitHub and copies it
rem                                      over (models, custom_nodes, user, input, output, venv stay)
rem  Usage: double-click, or   update_comfyui.bat "D:\path\to\ComfyUI"
rem ============================================================================================

set "COMFY=C:\AI_Inference\ComfyUI"
if not "%~1"=="" set "COMFY=%~1"
if exist "%~dp0main.py" if exist "%~dp0comfy\" if "%~1"=="" set "COMFY=%~dp0"
if "%COMFY:~-1%"=="\" set "COMFY=%COMFY:~0,-1%"

if not exist "%COMFY%\main.py" (
    echo [!] No ComfyUI in "%COMFY%" ^(main.py not found^).
    echo     Run it as:  update_comfyui.bat "D:\path\to\ComfyUI"
    goto :fail
)

rem --- the Python that has ComfyUI's packages: venv, .venv, or the portable build's embedded one
set "PY="
if exist "%COMFY%\venv\Scripts\python.exe"           set "PY=%COMFY%\venv\Scripts\python.exe"
if not defined PY if exist "%COMFY%\.venv\Scripts\python.exe" set "PY=%COMFY%\.venv\Scripts\python.exe"
if not defined PY if exist "%COMFY%\..\python_embeded\python.exe" set "PY=%COMFY%\..\python_embeded\python.exe" & set "EMB=-s"
if not defined PY (
    echo [!] No Python found for ComfyUI ^(looked for venv, .venv and python_embeded^).
    goto :fail
)

call :version OLDVER
echo.
echo  ComfyUI : %COMFY%
echo  Python  : %PY%
echo  Version : %OLDVER%
echo.

rem --- ComfyUI must not be running (pip can't replace files it has loaded)
netstat -ano | findstr /r /c:":8188 .*LISTENING" >nul
if not errorlevel 1 (
    echo [!] Something is listening on port 8188 - probably ComfyUI.
    echo     Close ComfyUI ^(and UnstableAI, if it started it^), then press a key.
    pause >nul
)

where git >nul 2>nul
set "HAVEGIT=%errorlevel%"
if exist "%COMFY%\.git\" if "%HAVEGIT%"=="0" goto :git
if exist "%COMFY%\.git\" echo [i] This is a git copy, but git is not installed - using the release download instead.
goto :zip

rem ============================================================================== git
:git
pushd "%COMFY%"
set "BR="
for /f "delims=" %%b in ('git rev-parse --abbrev-ref HEAD') do set "BR=%%b"
git fetch --tags origin
if errorlevel 1 ( popd & echo [!] git fetch failed - check your internet connection. & goto :fail )
if /i "%BR%"=="HEAD" (
    set "TAG="
    for /f "delims=" %%t in ('git tag -l "v*" --sort=-v:refname') do if not defined TAG set "TAG=%%t"
    if not defined TAG ( popd & echo [!] No release tags found. & goto :fail )
    echo [i] On a release tag - moving to the newest release, !TAG!.
    git checkout !TAG!
) else (
    echo [i] On branch %BR% - pulling.
    git pull --ff-only
)
if errorlevel 1 (
    popd
    echo.
    echo [!] git could not update. Usually local changes to ComfyUI's own files are in the way.
    echo     See them with:   cd /d "%COMFY%" ^&^& git status
    echo     Put them aside:  git stash      ^(then run this script again^)
    goto :fail
)
popd
goto :pip

rem ============================================================================== release zip
:zip
set "TMPD=%TEMP%\comfyui_update_%RANDOM%"
mkdir "%TMPD%"
echo [i] Downloading the newest ComfyUI release from GitHub...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol='Tls12';" ^
  "$r = Invoke-RestMethod 'https://api.github.com/repos/comfyanonymous/ComfyUI/releases/latest' -Headers @{'User-Agent'='update_comfyui'};" ^
  "Write-Host ('    release ' + $r.tag_name);" ^
  "Invoke-WebRequest $r.zipball_url -OutFile '%TMPD%\comfyui.zip' -Headers @{'User-Agent'='update_comfyui'};" ^
  "Expand-Archive '%TMPD%\comfyui.zip' '%TMPD%\x' -Force"
if errorlevel 1 ( echo [!] Download failed. & rmdir /s /q "%TMPD%" & goto :fail )
set "SRC="
for /d %%d in ("%TMPD%\x\*") do set "SRC=%%d"
if not exist "%SRC%\main.py" ( echo [!] The download has no main.py. & rmdir /s /q "%TMPD%" & goto :fail )
echo [i] Copying the new files over ComfyUI ^(your models, nodes, workflows and outputs are not touched^)...
robocopy "%SRC%" "%COMFY%" /E /NFL /NDL /NJH /NJS /NP /R:1 /W:1 ^
  /XD models custom_nodes user input output temp venv .venv .git ^
  /XF extra_model_paths.yaml
if errorlevel 8 ( echo [!] Copying failed - is ComfyUI still running? & rmdir /s /q "%TMPD%" & goto :fail )
rmdir /s /q "%TMPD%"
goto :pip

rem ============================================================================== python packages
:pip
echo.
echo [i] Updating ComfyUI's Python packages ^(torch stays as it is^)...
"%PY%" %EMB% -m pip install --disable-pip-version-check -r "%COMFY%\requirements.txt"
if errorlevel 1 (
    echo [!] pip failed - see above. ComfyUI's own files are updated; run this script again once it is fixed.
    goto :fail
)
if exist "%COMFY%\manager_requirements.txt" "%PY%" %EMB% -m pip install --disable-pip-version-check -q -r "%COMFY%\manager_requirements.txt"

call :version NEWVER
echo.
echo ============================================================
echo  ComfyUI updated: %OLDVER%  -^>  %NEWVER%
echo  Start ComfyUI again ^(or UnstableAI^).
echo ============================================================
pause
exit /b 0

:fail
echo.
echo Update did not finish.
pause
exit /b 1

rem --- reads __version__ from comfyui_version.py into the variable named %1
:version
set "%1=unknown"
if exist "%COMFY%\comfyui_version.py" (
    for /f "tokens=2 delims==" %%v in ('findstr /b "__version__" "%COMFY%\comfyui_version.py"') do set "%1=%%~v"
)
for /f "tokens=* delims= " %%a in ("!%1!") do set "%1=%%~a"
set "%1=!%1:"=!"
exit /b 0
