@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ==============================================
echo          MindSpark 本地版启动器
echo ==============================================
where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js。请安装 Node.js 22 或更高版本。
  pause
  exit /b 1
)
node -e "const v=process.versions.node.split('.').map(Number); if(v[0]<22){console.error('当前 Node.js 版本低于 22：'+process.versions.node);process.exit(1)}"
if errorlevel 1 (
  echo 请安装 Node.js 22 或更高版本后重试。
  pause
  exit /b 1
)
echo 正在启动本地 MindSpark。关闭此窗口即可停止本地服务。
node launcher.js
pause
