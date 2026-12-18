@echo off
rem Collects why ComfyUI / UnstableAI does not start in UnstableAI-Ubuntu into exec\linux\logs\diag.txt
rem (tests the Linux ComfyUI, copies UnstableAI's logs and config). Takes up to ~3 minutes.
cd /d "%~dp0"
wsl.exe -d UnstableAI-Ubuntu -u root -- true >nul 2>nul || ( echo UnstableAI-Ubuntu is not set up - run ubuntu_setup.bat first & pause & exit /b 1 )
wsl.exe -d UnstableAI-Ubuntu -u uai --cd "%~dp0." -- bash ./ubuntu_diag.sh
pause
