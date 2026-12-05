@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ==============================================
echo   不如買 0050？ — 一鍵同步更新到 GitHub 雲端
echo ==============================================
echo.
if not exist ".git" (
  echo [提示] 尚未連結 GitHub，請先參考「雲端永久網址部署教學.md」完成首次設定。
  pause
  exit /b 1
)
git add .
git commit -m "更新版本 %date% %time%"
git push
echo.
echo [完成] 已同步至 GitHub！Render 雲端將在 1-2 分鐘內自動更新上線（網址不變）。
pause
