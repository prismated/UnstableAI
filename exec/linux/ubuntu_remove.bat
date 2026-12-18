@echo off
rem Deletes UnstableAI-Ubuntu completely: Linux, its ComfyUI, the downloaded models and the Linux UnstableAI's
rem outputs (all in ubuntu\ext4.vhdx). The Windows side is not touched.
cd /d "%~dp0"
echo This deletes the Linux in "%~dp0ubuntu" with everything in it (ComfyUI, models, outputs).
set /p OK=Type YES to delete: 
if /i not "%OK%"=="YES" ( echo cancelled & pause & exit /b 0 )
wsl.exe --unregister UnstableAI-Ubuntu
if exist "%~dp0ubuntu" rmdir /s /q "%~dp0ubuntu"
echo removed
pause
