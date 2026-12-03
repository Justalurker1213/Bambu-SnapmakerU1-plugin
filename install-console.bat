@echo off
rem Text-mode installer (same steps as the graphical one, with questions in this window).
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if errorlevel 1 pause
