# 安全

Folio 是单人使用、默认只监听环回地址的本机任务台，不是多租户或企业权限系统。全新日常实例不设站点口令，升级保留已有口令。管理员在本机用 `folio passphrase set`、`clear` 或 `status` 管理；不要分享遗留的 `owner-passphrase.txt` 或代理令牌。

非环回监听且未设口令时，Folio 警告能连到工作台的人可能无需认证即可读写数据，但不会阻断访问。反向代理或隧道即使在 Folio 绑定环回地址时也可能对外提供入口；未见警告不代表未对外暴露。对外开放前请启用站点口令或可靠的外层认证。

Fresh daily sites have no passphrase. Upgrades keep any existing passphrase. Without one, anyone who can reach the workspace may read and modify its data. Folio warns on a non-loopback bind without a passphrase; a reverse proxy or tunnel can expose even a loopback-bound site without triggering that warning. Enable a site passphrase or reliable upstream authentication before exposing it.

## 报告漏洞

不要在公开 issue、拉取请求或讨论里写出口令、令牌、配对链接、利用步骤，或尚未修复的漏洞细节。

私人报告是前提。仓库托管到提供私人漏洞报告的平台之后，只使用该平台的私人报告入口（例如已经启用的 GitHub Private vulnerability reporting）。在这个入口可用之前，不要改用电子邮件、即时通讯或公开工单。本文件不提供联系地址，也不要另找维护者的个人账号。

报告写上版本或提交、影响范围和复现要点即可。维护者确认并发布修复之前，请不要公开细节。

## 部署时不要放宽

- `DESK_ALLOWED_HOSTS` 不要写 `*`。未列入的主机名保持 403。
- 没有 `DESK_CONTAINER=1` 时不要绑定 `0.0.0.0`。进程会退出。
- 容器不要把端口发布到宿主。隧道和容器走同一个 Docker 网络，由 `DESK_ALLOWED_HOSTS` 点名放行浏览器的 Host。
- 不要提交 `.env`、`data/` 或真实密钥。

## 单任务限时只读链接

启用站点口令后，已登录的人可以为某一张任务生成限时只读链接。凭据是独立的高熵 `fsh_` 值，数据库只存哈希，创建响应之外不再返回明文。公开读取是 `GET /api/share`，凭据只放在请求头 `X-Folio-Share-Token`。推荐地址是 `/share#<token>`：片段不会作为路径发给源站。不要把凭据放进 query string。如果改用路径段，上游反代的访问日志可能记下凭据。

这条链接不签发、不读取、不依赖 `folio_session`。它不能调用人类写接口、其他人类读接口、附件下载或 Agent REST/MCP。未设口令时管理接口拒绝创建，公开读取与错误、过期、作废、任务已删除一样返回同一个 `404`。`folio passphrase clear` 在清除口令和会话的同一事务中删除全部链接；再次设置口令不会恢复它们。轮换口令（已有口令时 `folio passphrase set`）保留未过期链接。

环回默认、`DESK_ALLOWED_HOSTS`、`Origin` / `x-desk-csrf`、安全响应头和附件下载都不因分享链接放宽。日志会按 `fsh_` 前缀打码；不要把完整链接写进活动记录。
