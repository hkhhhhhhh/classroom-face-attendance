# 课堂人脸签到 · 教师网页版

面向课堂的本机开发初版。教师通过浏览器管理班级、录入人脸、发起定时或手动签到、核对识别结果，也可以手动签到、请假代签、撤销及导出已签和未签名单。学生无需安装应用。

## 在 Windows 上运行

需要 Windows x64 和 64 位 Python 3.12。在仓库根目录打开 PowerShell，首次使用时联网安装已锁定的依赖。

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --only-binary=:all: --require-hashes -r requirements.lock
New-Item -ItemType Directory -Force work\tmp | Out-Null
.\Start-Web.cmd
```

以后可直接双击 `Start-Web.cmd`。保留启动窗口，在浏览器打开窗口显示的本机网址。教师账号为 `teacher`，密码每次启动随机生成。按 Ctrl+C 停止服务。

首次启动会生成虚构班级。先试用手动签到，确认报表正常后再测试摄像头。录入和识别都需要主动开启摄像头，识别候选人须由教师确认。详见[使用与测试](web/使用与测试.md)。

## 数据与限制

- 仅用于本机开发，暂未提供微信小程序、多教师权限或生产部署配置。请使用虚构名单，勿上传学生资料、照片、模板或考勤报表。
- 仓库附带 OpenCV YuNet、SFace 通用模型及其许可文件。运行时在本机校验模型，不需要联网获取模型。
- 本地 SQLite 文件位于 `web/data/attendance.sqlite3`。应用不保存拍摄原图。人脸模板由 Windows 当前用户的 DPAPI 保护，换机器或用户可能需要重新录入。姓名、学号及考勤明细未单独加密。
- 未启用活体检测，识别阈值未经真人校准。保留手动签到并核对本人。

## 验证

在完成上面的环境准备后运行。第一条命令使用临时数据库。第二条命令可选，需要 Node.js，使用模拟摄像头。

```powershell
.\.venv\Scripts\python.exe -I -B -X utf8 web\tests\check.py
node --test web/tests/camera.test.cjs
```

## 开源许可

本项目新增代码采用 [MIT 许可](LICENSE)。项目基于 [AttendSmart](https://github.com/Harshadvighe/AttendSmart) 部分源码改造。YuNet 和 SFace 模型分别保留 MIT 和 Apache-2.0 许可。上游版本、署名与模型许可见[第三方说明](THIRD-PARTY.md)。
