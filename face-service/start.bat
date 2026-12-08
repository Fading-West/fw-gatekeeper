@echo off
py -m uvicorn main:app --app-dir "%~dp0." --host 0.0.0.0 --port 5557 --reload --reload-dir "%~dp0."
