@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PC Remote
if not exist "%~dp0node_modules" (
  echo Сначала распакуй архив и запусти install.bat
  pause
  exit /b 1
)
:loop
node server/index.js
echo.
echo Сервер остановился. Перезапуск через 3 секунды (закрой окно, чтобы выйти)...
timeout /t 3 >nul
goto loop
