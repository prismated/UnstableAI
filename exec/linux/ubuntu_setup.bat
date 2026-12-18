@echo off
rem Creates a separate Linux (Ubuntu 24.04 in WSL 2) that lives only in this folder (ubuntu\), with a brand-new
rem ComfyUI inside it - nothing of the Windows ComfyUI or its models is used. Run again to finish or repair it.
rem   ubuntu_setup.bat              Linux + ComfyUI (with PyTorch for your NVIDIA GPU)
rem   ubuntu_setup.bat -NoComfyUI   Linux only (enough to build)
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0ubuntu_setup.ps1" %*
pause
