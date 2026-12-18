@echo off
rem Stops UnstableAI-Ubuntu completely - the Linux UnstableAI, its ComfyUI and everything else running in it.
rem Nothing is deleted. Use it when Windows' UnstableAI finds the Linux ComfyUI instead of its own.
wsl.exe --terminate UnstableAI-Ubuntu
echo UnstableAI-Ubuntu stopped.
pause
