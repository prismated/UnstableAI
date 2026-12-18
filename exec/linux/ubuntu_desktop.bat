@echo off
rem The Linux desktop (Xfce) of UnstableAI-Ubuntu in a window. The first time it installs the desktop (~300 MB).
rem The newest out\*.run (build_linux_wsl.bat --onefile) is put on it - double-click to start UnstableAI.
rem To drop your own files on it: in Explorer open  \\wsl.localhost\UnstableAI-Ubuntu\home\uai\Desktop
rem Close the window (or Applications > Log Out) to end it.
cd /d "%~dp0"
wsl.exe -d UnstableAI-Ubuntu -u root -- true >nul 2>nul || ( echo [desktop] UnstableAI-Ubuntu is not set up - run ubuntu_setup.bat first & pause & exit /b 1 )
wsl.exe -d UnstableAI-Ubuntu -u uai --cd "%~dp0." -- bash ./ubuntu_desktop.sh
if errorlevel 1 pause
