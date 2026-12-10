@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PC Remote - установка

if not exist "%~dp0package.json" (
  echo.
  echo  Ты запустил install.bat прямо из ZIP-архива - так не сработает.
  echo  Закрой это окно, нажми на архив правой кнопкой - "Извлечь все",
  echo  открой распакованную папку "PC Remote" и запусти install.bat оттуда.
  echo.
  pause
  exit /b 1
)

where node >nul 2>nul
if errorlevel 1 (
  echo Не найден Node.js. Ставлю через winget...
  winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
  echo.
  echo Node.js установлен. Закрой это окно и запусти install.bat ещё раз.
  pause
  exit /b
)

where tailscale >nul 2>nul
if errorlevel 1 if not exist "C:\Program Files\Tailscale\tailscale.exe" (
  echo Ставлю Tailscale - он нужен, чтобы телефон видел компьютер из любого места...
  winget install -e --id Tailscale.Tailscale --accept-package-agreements --accept-source-agreements
)

echo.
echo Устанавливаю зависимости (пару минут)...
call npm install --omit=dev
if %errorlevel% neq 0 (
  echo Ошибка установки. Пришли текст выше, разберёмся.
  pause
  exit /b 1
)

echo.
echo ============================================================
echo  Готово! Осталось войти в аккаунты (один раз):
echo.
echo  1. Codex:  выполню сейчас "npx codex login" - откроется браузер.
echo  2. Claude: установи Claude Code и войди - см. README.md, шаг 3.
echo  3. Tailscale: войди в программе Tailscale (значок в трее).
echo ============================================================
echo.
choice /m "Войти в Codex сейчас"
if %errorlevel%==1 call npx codex login

echo.
echo Теперь запусти start.bat
pause
