@echo off
rem Builds a fresh UnstableAI-linux-x86_64.tar.gz from the current source (app\, web\, comfy_nodes\) in
rem UnstableAI-Ubuntu, then puts a copy in Linux at /home/uai/UnstableAI-linux-x86_64.tar.gz (replacing the old one).
rem   result on Windows:  exec\linux\out\UnstableAI-linux-x86_64.tar.gz   (and out\UnstableAI\ unpacked)
rem   result in Linux:    /home/uai/UnstableAI-linux-x86_64.tar.gz
rem Takes a few minutes (the first time longer: it sets up its build tools in Linux).
setlocal
cd /d "%~dp0"
wsl.exe -d UnstableAI-Ubuntu -u root -- true >nul 2>nul || ( echo [build] UnstableAI-Ubuntu is not set up - run ubuntu_setup.bat first ^(ubuntu_setup.bat -NoComfyUI is enough to build^) & pause & exit /b 1 )
wsl.exe -d UnstableAI-Ubuntu -u uai --cd "%~dp0." -- bash -c "bash ./build_linux.sh && cp -f out/UnstableAI-linux-x86_64.tar.gz ~/ && echo && echo '[build] copied to /home/uai/UnstableAI-linux-x86_64.tar.gz'"
if errorlevel 1 ( echo [build] failed - see above & pause & exit /b 1 )
pause
