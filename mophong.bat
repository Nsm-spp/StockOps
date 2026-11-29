@echo off
rem Mô phỏng nhiệt độ kho chỉ với 1 cú bấm đúp: mở 2 cửa sổ
rem   - StockOps bản dev (cổng PORT trong .env, thường 5001)
rem   - temp_sim (cổng 5101) tự gửi nhiệt độ 4 khu vào StockOps qua /api/ingest/sensor
rem rồi mở 2 trang web. Tắt: đóng 2 cửa sổ đó (hoặc Ctrl+C trong từng cửa sổ).
rem Cần trong .env: INGEST_KEY (chuỗi dài), STOCKOPS_URL=http://localhost:<PORT>, TEMP_SIM_PUSH=1 (xem sims\temp_sim\README.md).
chcp 65001 >nul
cd /d "%~dp0"

rem Không chạy ở thư mục bản chạy thật: server ở đó do Task Scheduler quản lý (ADR-019)
if exist .live (
  echo Day la thu muc ban chay that. Hay chay mophong.bat trong thu muc dev.
  pause & exit /b 1
)
if not exist .venv (
  echo Chua co .venv: bam dup chay.bat truoc de cai dat.
  pause & exit /b 1
)

rem Đọc cổng StockOps, địa chỉ temp_sim gửi tới và khóa từ .env
set PORT=5000
set URL=
set KEY=
for /f "tokens=1,* delims==" %%a in ('findstr /b /c:"PORT=" .env') do set PORT=%%b
for /f "tokens=1,* delims==" %%a in ('findstr /b /c:"STOCKOPS_URL=" .env') do set URL=%%b
for /f "tokens=1,* delims==" %%a in ('findstr /b /c:"INGEST_KEY=" .env') do set KEY=%%b
if "%KEY%"=="" (
  echo Thieu INGEST_KEY trong .env: StockOps se tu choi du lieu cua temp_sim.
  pause & exit /b 1
)
if not "%URL%"=="http://localhost:%PORT%" (
  echo Canh bao: temp_sim se gui toi %URL% nhung StockOps dev chay o cong %PORT%.
  echo Sua STOCKOPS_URL trong .env thanh http://localhost:%PORT% de gui vao ban dev.
  pause
)

rem Cổng nào đã có server chạy thì không mở thêm (tránh lỗi trùng cổng khi bấm đúp 2 lần)
netstat -ano | findstr /r /c:":%PORT% .*LISTENING" >nul && (
  echo StockOps da chay san o cong %PORT%.
) || (
  start "StockOps dev - cong %PORT%" .venv\Scripts\python.exe app.py
)
netstat -ano | findstr /r /c:":5101 .*LISTENING" >nul && (
  echo temp_sim da chay san o cong 5101. Muon doc lai .env thi dong cua so temp_sim roi chay lai file nay.
) || (
  start "temp_sim - cong 5101" .venv\Scripts\python.exe -m sims.temp_sim.app
)

echo Doi server khoi dong (khoang 8 giay) ...
ping -n 9 127.0.0.1 >nul
start "" http://localhost:5101
start "" http://localhost:%PORT%
echo Xong. temp_sim: http://localhost:5101   StockOps: http://localhost:%PORT%
