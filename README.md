# 课堂人脸签到 · 网页版

本机开发版。任何人都可以创建个人账号，通过浏览器管理班级、录入人脸、发起定时或手动签到、核对识别结果，也可以手动签到、请假代签、撤销及导出已签和未签名单。学生无需安装应用。

## 在 Windows 上运行

需要 Windows x64 和 64 位 Python 3.12。在仓库根目录打开 PowerShell，首次使用时联网安装已锁定的依赖。

```powershell
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --only-binary=:all: --require-hashes -r requirements.lock
New-Item -ItemType Directory -Force work\tmp | Out-Null
.\Start-Web.cmd
```

以后可直接双击 `Start-Web.cmd`。保留启动窗口，在浏览器打开窗口显示的本机网址。选择“创建账号”，设置用户名和密码后直接进入。账号之间不共享名单和签到记录。按 Ctrl+C 停止服务。

新账号从“创建第一份名单”开始。查看旧记录和示例班级时，用 `teacher` 和启动窗口的本次密码登录。升级前请关闭所有旧服务，避免旧程序连接新版数据库。

先试用手动签到，确认报表正常后再测试摄像头。教师授权开启连续签到后，请同学依次靠近镜头并居中。系统只比对清晰且明显位于前方的一张脸，连续两次匹配同一学生就自动签到。背景有人时可以继续，无法区分前后时会提示排队。窗口支持暂停、关闭和定时结束。录入模板仍需单人入镜并手动拍摄。详见[使用与测试](web/使用与测试.md)。

## 数据与限制

- 仅用于本机开发，暂未提供微信小程序或生产部署配置。请使用虚构名单，勿上传学生资料、照片、模板或考勤报表。
- 仓库附带 OpenCV YuNet、SFace 通用模型及其许可文件。运行时在本机校验模型，不需要联网获取模型。
- 升级旧库前会在同目录创建一次备份。可选的 [PostgreSQL 测试模式](web/使用与测试.md#数据库与升级) 使用独立库，切换时不会自动复制原有数据。
- 本地 SQLite 文件位于 `web/data/attendance.sqlite3`。应用不保存拍摄原图。人脸模板由 Windows 当前用户的 DPAPI 保护，换机器或用户可能需要重新录入。姓名、学号及考勤明细未单独加密。
- 未启用活体检测，识别阈值未经真人校准。保留手动签到并核对本人。

## 更换人脸算法

教师网页通过原有接口调用 [FaceService](web/core/faces.py)。默认使用 YuNet 和 SFace，模型适配器实现 [FaceEngine](web/core/face_engine.py)，[模板模块](web/core/face_templates.py) 负责加密存取和版本检查。新算法可以先经 `create_app(..., face_engine=实例)` 在临时库中验证。[接入步骤及回退注意事项](web/使用与测试.md#更换人脸算法)

## 验证

在完成上面的环境准备后运行。第一条命令使用临时数据库。第二条命令可选，需要 Node.js，使用模拟摄像头。

```powershell
.\.venv\Scripts\python.exe -I -B -X utf8 web\tests\check.py
node --test web/tests/camera.test.cjs
```

## 开源许可

本项目新增代码采用 [MIT 许可](LICENSE)。项目基于 [AttendSmart](https://github.com/Harshadvighe/AttendSmart) 部分源码改造。YuNet 和 SFace 模型分别保留 MIT 和 Apache-2.0 许可。上游版本、署名与模型许可见[第三方说明](THIRD-PARTY.md)。
