@echo off
chcp 65001 >nul
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\PC Remote.lnk" 2>nul
echo Автозапуск выключен.
pause
