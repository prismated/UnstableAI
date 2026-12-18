@echo off
rem Installs or repairs the Linux ComfyUI in UnstableAI-Ubuntu (/home/uai/ComfyUI): missing packages, and a PyTorch
rem without CUDA is replaced by the CUDA one for your NVIDIA driver. Models and settings stay.
cd /d "%~dp0"
wsl.exe -d UnstableAI-Ubuntu -u root -- true >nul 2>nul || ( echo UnstableAI-Ubuntu is not set up - run ubuntu_setup.bat first & pause & exit /b 1 )
wsl.exe -d UnstableAI-Ubuntu -u uai --cd "%~dp0." -- bash ./ubuntu_comfyui.sh
pause
