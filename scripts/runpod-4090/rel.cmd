@echo off
rem Release stages on the build PC. The template owner's key stays in its one .env file.
setlocal
set "RUNPOD_RELEASE_DIR=%~dp0state"
node "%~dp0scripts\runpod-release.mjs" %* --env-file "%USERPROFILE%\code\comfyui-mcp\.env"
exit /b %ERRORLEVEL%
