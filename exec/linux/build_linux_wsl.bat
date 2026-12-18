@echo off
rem Builds the Linux version from Windows, in UnstableAI-Ubuntu (ubuntu_setup.bat makes it, once).
rem   build_linux_wsl.bat            out\UnstableAI\ + out\UnstableAI-linux-x86_64.tar.gz
rem   build_linux_wsl.bat --onefile  also out\UnstableAI-linux-x86_64.run (one file - ubuntu_desktop.bat puts it on the desktop)
rem The build runs on Ubuntu 24.04 and newer Linux systems. ubuntu_run.bat starts it right away.
setlocal
cd /d "%~dp0"
wsl.exe -d UnstableAI-Ubuntu -u root -- true >nul 2>nul || ( echo [build] UnstableAI-Ubuntu is not set up - run ubuntu_setup.bat first ^(ubuntu_setup.bat -NoComfyUI is enough to build^) & pause & exit /b 1 )
wsl.exe -d UnstableAI-Ubuntu -u uai --cd "%~dp0." -- bash ./build_linux.sh %*
if errorlevel 1 ( echo [build] failed - see above & pause & exit /b 1 )
pause
