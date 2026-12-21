@echo off
rem 双击启动：habblaud + 上报器。关掉这个窗口（或 Ctrl+C）就一起退出。
node "%~dp0office.mjs"
if errorlevel 1 pause
