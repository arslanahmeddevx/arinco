@echo off
title Email Sending Tool - Auto Restart
color 0A

:LOOP
echo ============================================
echo   Email Sending Tool - Starting Server...
echo ============================================
echo Server URL: http://localhost:3000
echo Press Ctrl+C to stop completely
echo.

node server.js

echo.
echo *** Server stopped or crashed! ***
echo Restarting in 5 seconds...
echo.
timeout /t 5 /nobreak
goto LOOP
