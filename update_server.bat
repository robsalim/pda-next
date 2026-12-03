@echo off
REM ============================================================
REM  update_server.bat - zero-downtime update of pda-server.exe
REM ============================================================
REM  Place this file next to pda-server.exe (target\release\).
REM
REM  Usage:
REM     update_server.bat            [release build, port 8082]
REM     update_server.bat 9000       [release build, custom port]
REM     update_server.bat 8082 debug [debug build, faster compile]
REM
REM  Flow:
REM     1. Copy the currently running pda-server.exe to a temp file
REM     2. Stop the running pda-server.exe
REM     3. Start the temp copy  (keeps the service answering)
REM     4. cargo build --release -p pda-server
REM     5. Stop the temp copy
REM     6. Start the freshly built pda-server.exe
REM
REM  If the build fails, the temp copy is left running so the old
REM  service keeps working.

setlocal enabledelayedexpansion

REM --- paths ---
REM %~dp0 = folder of this .bat (target\release\), with trailing backslash.
set "REL=%~dp0pda-server.exe"
set "TMP_EXE=%TEMP%\pda-server-temp.exe"
REM Workspace root = two levels up from target\release\.
set "ROOT=%~dp0..\.."

REM --- args: port (default 8082), build profile (default release) ---
set "PORT=%~1"
if "%PORT%"=="" set "PORT=8082"
set "PROFILE=release"
if /I "%~2"=="debug" set "PROFILE=debug"

echo.
echo ============================================================
echo  PDA server update  -  port %PORT%  -  %PROFILE% build
echo ============================================================

REM ------------------------------------------------------------
REM  1. Copy running binary to temp (only if a server is running)
REM ------------------------------------------------------------
echo.
echo [1] Copy old binary to temp...
set "HAD_RUNNING=0"
tasklist /FI "IMAGENAME eq pda-server.exe" /NH 2>nul | find /I "pda-server.exe" >nul
if errorlevel 1 (
    echo     [!!] No running pda-server found - will build fresh and start once.
) else (
    copy /Y "%REL%" "%TMP_EXE%" >nul
    if errorlevel 1 (
        echo     [XX] Failed to copy "%REL%" to "%TMP_EXE%".
        exit /b 1
    )
    set "HAD_RUNNING=1"
    echo     [OK] Copied to %TMP_EXE%
)

REM ------------------------------------------------------------
REM  2. Stop running pda-server.exe
REM ------------------------------------------------------------
echo.
echo [2] Stop running pda-server...
if "%HAD_RUNNING%"=="1" (
    taskkill /IM pda-server.exe /F >nul 2>nul
    timeout /t 2 /nobreak >nul
    echo     [OK] Stopped
) else (
    echo     [!!] Nothing to stop
)

REM ------------------------------------------------------------
REM  3. Start temp copy (keeps service alive during the build)
REM ------------------------------------------------------------
echo.
echo [3] Start temporary server...
if "%HAD_RUNNING%"=="1" (
    set "PDA_PORT=%PORT%"
    start "PDA temp" "%TMP_EXE%"
    timeout /t 5 /nobreak >nul
    echo     [OK] Temp server started on port %PORT%
) else (
    echo     [!!] No temp binary - service will be down during build
)

REM ------------------------------------------------------------
REM  4. Build
REM ------------------------------------------------------------
echo.
echo [4] cargo build --%PROFILE% -p pda-server ...
pushd "%ROOT%"
cargo build --%PROFILE% -p pda-server
set "RC=!errorlevel!"
popd
if not "!RC!"=="0" (
    echo.
    echo     [XX] cargo build FAILED ^(exit !RC!^).
    if "%HAD_RUNNING%"=="1" (
        echo     Restoring old service from temp copy...
        set "PDA_PORT=%PORT%"
        start "PDA restore" "%TMP_EXE%"
    )
    echo     Old binary left untouched. Update aborted.
    exit /b 1
)
if not exist "%REL%" (
    echo     [XX] Build OK but "%REL%" not found.
    exit /b 1
)
echo     [OK] Built %REL%

REM ------------------------------------------------------------
REM  5. Stop temp copy
REM ------------------------------------------------------------
echo.
echo [5] Stop temporary server...
if "%HAD_RUNNING%"=="1" (
    taskkill /IM pda-server-temp.exe /F >nul 2>nul
    timeout /t 2 /nobreak >nul
    del "%TMP_EXE%" >nul 2>nul
    echo     [OK] Temp server stopped
) else (
    echo     [!!] No temp process to stop
)

REM ------------------------------------------------------------
REM  6. Start new server
REM ------------------------------------------------------------
echo.
echo [6] Start new pda-server...
set "PDA_PORT=%PORT%"
start "PDA" "%REL%"
timeout /t 3 /nobreak >nul
echo     [OK] New server started on port %PORT%

echo.
echo Done. Service available at http://localhost:%PORT%
echo.
endlocal
