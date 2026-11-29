# 时空跃动 · 排位结算权威服务器

这是排位赛的反作弊结算服务（Cloudflare Worker）。**只负责排位赛**：开局登记、结尾收数据、异常检测、胜负判定、处罚、写库。

> 普通多人联机、房间、聊天继续走 MQTT 点对点，每一帧都不经过本服务器。

---

## 这个仓库里有什么

| 文件 | 作用 | 是否必须上传 |
|---|---|---|
| `worker.js` | 结算服务器主程序 | ✅ 必须 |
| `wrangler.toml` | Cloudflare Worker 配置 | ✅ 必须 |
| `supabase-setup.sql` | 数据库建表与权限脚本（在 Supabase 后台执行一次即可） | 建议上传（备查） |
| `test.mjs` | 本地逻辑测试（16 项） | 可选 |

---

## 用 Git 集成部署（推荐）

1. 在 Cloudflare 后台：**Workers & Pages → Create → Workers → Connect to Git**。
2. 授权 GitHub，选中本仓库。
3. 构建配置：
   - **Root directory**：留空（仓库根目录，配置就在根目录）。
   - **Build command**：留空。
   - **Deploy command**：留空（Cloudflare 识别到 `wrangler.toml` 会自动部署）。
4. 点 **Save and Deploy**，等它首次部署完成。

---

## 部署后还要做三件事

部署本身不会自动带上密钥和 KV，需要手动补齐：

### 1. 建 KV 命名空间

- **Workers & Pages → KV → Create a namespace**，名字填 `SETTLE_KV`。
- 建好后进入你的 Worker → **Settings → Bindings → Add binding → KV**，变量名填 `SETTLE_KV`，绑定刚建的命名空间。

### 2. 添加 4 个密钥

Worker → **Settings → Variables → Add variable**，逐个添加（类型选 Secret，不要勾选普通文本）：

| 变量名 | 值 |
|---|---|
| `SUPABASE_URL` | `https://cfwkkexvbxpbtxnrgzqg.supabase.co` |
| `SUPABASE_ANON_KEY` | 项目 anon public key |
| `SUPABASE_SERVICE_ROLE_KEY` | 项目 service_role key（**仅服务器持有，绝不外泄**） |
| `SETTLE_SECRET` | 一段自定义随机字符串，用于给身份 token 签名 |

### 3. 绑定自定义域名

- 前提：`cc.cd` 这个主域已接入你的 Cloudflare 账号。
- Worker → **Settings → Domains & Routes → Add**，填 `ltyfw.cc.cd`，即可通过 `https://ltyfw.cc.cd` 访问结算接口。

---

## 数据库准备

在 Supabase 后台 SQL Editor 里执行一遍 `supabase-setup.sql`（幂等，可重复执行）。它会建封禁表 `rank_bans`、处罚函数，并撤销客户端直调结算 RPC 的权限——这样作弊者没法绕过结算服务器直接刷分。

---

## 健康检查

部署并绑定域名后，浏览器打开：

```
https://ltyfw.cc.cd/health
```

返回 JSON 且状态正常即表示 Worker 已工作。

---

## 接口一览

| 路径 | 作用 |
|---|---|
| `GET /health` | 健康检查 |
| `POST /match/start` | 排位开局登记，返回签名 token |
| `POST /match/submit` | 对局结束提交数据，服务端校验、判罚、写库 |
| `POST /ban/check` | 客户端进排位前自查封禁状态 |

---

*github.com/Lty5418 版权所有*
