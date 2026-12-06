@echo off
cd /d "%~dp0"
node bridge-daemon.mjs >> bridge.log 2>&1
