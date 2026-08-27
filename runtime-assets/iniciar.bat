@echo off
title Servidor WaleLink - Iniciar Ejecutable
color 0b
cls
echo ============================================================
echo      INICIANDO SERVIDOR WALELINK (BASE DE DATOS LOCAL)
echo ============================================================
echo.
echo Servidor escuchando en: http://localhost:3001
echo Para acceder desde otros equipos de la red local, usa la IP
echo que se mostrara abajo en la consola (ej: http://192.168.X.X:3001).
echo.
echo ============================================================
echo  POR FAVOR, NO CIERRES ESTA VENTANA MIENTRAS USES EL SISTEMA
echo ============================================================
echo.

walelink.exe

pause
