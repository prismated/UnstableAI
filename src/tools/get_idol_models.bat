@echo off
setlocal EnableExtensions EnableDelayedExpansion
rem ---------------------------------------------------------------------------------------------------------------
rem  Idol (Comfy-Org's fine-tune of TripoSplat: one picture -> 3D gaussian splat) for UnstableAI's 3D View tab.
rem  Downloads the model files into DEST and links them into ComfyUI's model folders (symbolic links, so the files
rem  stay on G:). Files that are already there are kept (an unfinished download continues).
rem  Symbolic links need Windows Developer Mode or an administrator prompt - the script asks for one when needed.
rem  A Hugging Face token is used if the HF_TOKEN environment variable is set (not needed for these files).
rem ---------------------------------------------------------------------------------------------------------------
set "DEST=G:\AI_3\idol"
set "COMFY=C:\AI_Inference\ComfyUI"
set "HF=https://huggingface.co"

rem  folder | file | repository path
set "F1=diffusion_models|idol_fp16.safetensors|Comfy-Org/Idol/resolve/main/diffusion_models/idol_fp16.safetensors"
set "F2=clip_vision|dino_v3_vit_h_bf16.safetensors|Comfy-Org/Idol/resolve/main/clip_vision/dino_v3_vit_h_bf16.safetensors"
set "F3=vae|idol_decoder_fp16.safetensors|Comfy-Org/Idol/resolve/main/vae/idol_decoder_fp16.safetensors"
set "F4=vae|flux2-vae.safetensors|Comfy-Org/Idol/resolve/main/vae/flux2-vae.safetensors"
set "F5=background_removal|birefnet.safetensors|Comfy-Org/BiRefNet/resolve/main/background_removal/birefnet.safetensors"

echo.
echo  Idol models  ->  %DEST%
echo  links in     ->  %COMFY%\models
echo.
if not exist "%COMFY%\models" (
  echo  ComfyUI's models folder was not found: %COMFY%\models
  echo  Edit COMFY at the top of this file.
  goto :end
)

rem --- symbolic links possible here? (Developer Mode or administrator); otherwise ask for administrator rights
set "PROBE=%TEMP%\uai_link_probe_%RANDOM%"
mklink "%PROBE%" "%~f0" >nul 2>&1
if exist "%PROBE%" (
  del "%PROBE%" >nul 2>&1
) else (
  echo  Making symbolic links needs administrator rights here - asking for them...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  goto :eof
)

where curl >nul 2>&1 || (echo  curl.exe was not found ^(Windows 10 1803 or newer has it^). & goto :end)
set "AUTH="
if defined HF_TOKEN set "AUTH=-H "Authorization: Bearer %HF_TOKEN%""

set FAILED=0
for %%N in (1 2 3 4 5) do (
  for /f "tokens=1-3 delims=|" %%a in ("!F%%N!") do call :one "%%a" "%%b" "%%c"
)
echo.
if "%FAILED%"=="0" (
  echo  Done. In UnstableAI: Refresh models, then 3D View tab ^> Model: Idol.
) else (
  echo  %FAILED% file^(s^) failed - run this again to continue the downloads.
)
goto :end

:one
set "SUB=%~1" & set "NAME=%~2" & set "SRC=%~3"
set "TGT=%DEST%\%SUB%\%NAME%"
set "LNK=%COMFY%\models\%SUB%\%NAME%"
if not exist "%DEST%\%SUB%" mkdir "%DEST%\%SUB%"
if not exist "%COMFY%\models\%SUB%" mkdir "%COMFY%\models\%SUB%"
rem ComfyUI already has a real file of that name (e.g. BiRefNet from the TripoSplat models): nothing to do
if exist "%LNK%" (
  fsutil reparsepoint query "%LNK%" >nul 2>&1 || (echo  [have]     %SUB%\%NAME%  ^(already in ComfyUI^) & goto :eof)
)
if exist "%TGT%" (
  echo  [have]     %DEST%\%SUB%\%NAME%
) else (
  echo  [download] %NAME%
  curl -L --fail --retry 5 --retry-delay 3 -C - %AUTH% -o "%TGT%.part" "%HF%/%SRC%"
  if errorlevel 1 (
    echo  [failed]   %NAME%
    set /a FAILED+=1
    goto :eof
  )
  move /y "%TGT%.part" "%TGT%" >nul
)
if exist "%LNK%" (
  echo  [linked]   %SUB%\%NAME%
) else (
  mklink "%LNK%" "%TGT%" >nul && echo  [link]     %SUB%\%NAME%  -^>  %TGT% || (echo  [failed]   link %LNK% & set /a FAILED+=1)
)
goto :eof

:end
echo.
pause
