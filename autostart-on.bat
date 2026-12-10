@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\PC Remote.lnk"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut('%LNK%'); $s.TargetPath='%~dp0start.bat'; $s.WorkingDirectory='%~dp0'; $s.WindowStyle=7; $s.Save()"
echo PC Remote будет запускаться вместе с Windows (свёрнутым окном).
echo Отключить: удали ярлык "PC Remote" из папки автозагрузки или запусти autostart-off.bat
pause
