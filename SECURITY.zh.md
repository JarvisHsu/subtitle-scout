# 安全策略

[English](./SECURITY.md)

## 报告漏洞

凭据泄露、认证绕过、任意写文件、路径穿越、数据丢失类问题，不要开公开 issue。请通过 GitHub 的**私密漏洞报告**（本仓库已开启）私下提交：打开仓库 **Security** 页 → **Report a vulnerability**，或直接访问 <https://github.com/JarvisHsu/subtitle-scout/security/advisories/new>。

请包含：

- 影响简述
- 使用合成路径与合成凭据的复现步骤
- 受影响的 commit 或发行版
- 必要的配置或字幕源前提

报告中不要包含真实 API key、密码、媒体路径、私有主机名或个人数据。

## 部署

- `.env` 不得进入 Git。字幕源 / TMDB / LLM 凭据由设置向导写入数据库而非环境变量，数据目录同样不要进 Git
- dashboard 对他人可见时，只挂载需要的媒体路径
- 首次启动后立即完成管理员向导
- 未阅读并接受相关站点条款前，请在设置页 Providers 中保持 SubHD 与 Zimuku 开关关闭
