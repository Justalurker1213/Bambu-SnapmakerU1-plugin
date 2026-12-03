@echo off
rem Opens the graphical installer. For the text-mode installer use install-console.bat.
start "" %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "%~dp0install-gui.ps1"
