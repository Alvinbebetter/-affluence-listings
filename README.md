# Affluence 房源系统

自动读取 Affluence WhatsApp 房源群 → AI 整理（去掉佣金、co-broke、电话，尊重“不可公开”）→ 客户网站 + Facebook 专页每天自动轮流发 + Marketplace 每日发帖包 + 客户跟进。

## 它怎么运作

| 部分 | 做法 |
|---|---|
| 读群 | Baileys（开源）以“已连接设备”方式只读你选的群，从不发消息。第一次连接会拿最近 60 天的记录。更旧的用“导出聊天”导入。 |
| 半年记录 | 只收最近 6 个月的消息。网站显示这半年内还没租/卖的全部房源；有人重新发就算还在。 |
| 去重 | 同一个单位（类别、价钱、地点、面积、房间一样）不管谁发、发几次，都只算一条，用最新的内容，佣金备注保留。 |
| 分组 | 同一个 agent 2.5 分钟内发的照片和文字算一个帖子。“已租/已卖”：回复原帖的直接下架；没回复的，先看同一个 agent 的房源里地点/价钱对不对得上，再让 AI 判断（很有把握才下架）；没把握的放进“待确认”，不会自动下架。之后有人重新发，就自动变回在架。 |
| AI | Gemini 免费额度。先用规则筛掉闲聊；剩下的每 15 个帖子合成 1 次 AI 调用，只送文字不送照片。主力 Flash-Lite（免费约 500 次/天，我们最多用 350），用完或被限就自动换 Gemma 4（免费约 14,400 次/天）。不用 Flash（免费只有 20 次/天）。所有公开文字再过一道规则过滤：佣金、%、co-broke、电话、网址一律删掉。 |
| 网站 | `/` 客户看的房源列表（出租/出售/土地/商业、搜索、价钱、房间），每条有 WhatsApp 你的按钮。不可公开、已租卖、超过 90 天没再出现的不显示。 |
| 管理 | `/admin`（加到 iPhone 主画面当 App 用）：房源、确认、改内容、看原文和佣金、Marketplace 发帖包、状态更新、客户跟进、设置。 |
| 客户消息提醒 | 只提醒，不自动回复。你的私人 WhatsApp 和专页 Messenger 收到跟房子有关的消息（提到房源编号、地点或租/买字眼），手机马上跳通知，写明可能是哪条房源，按一下就去回复。在“客户消息”页能加入跟进。 |
| 发帖记录 | “发帖记录”页看每条什么时候发去哪里、FB 帖子链接、失败原因；每条房源页也有自己的记录。 |
| FB 专页 | 官方 Graph API，每天最多 5 条（可改）。只挑还在架、清楚照片 ≥3 张、价钱地点齐全的；同一条 14 天内不重发；没发过的先发，再按好看程度，再轮到最久没发的，旧的好房源会循环再发。类别交替。默认关闭，你在首页打开。 |
| Marketplace | 没有官方接口，机器人发会被封号，所以每天用同样标准挑 5 条：存照片 → 复制文字 → 打开 Marketplace → 按已发。 |
| 广告规定 | 每条帖子底部自动加：你的名字、REN 号码、手机、公司名、公司 E 号码、公司电话（MEAS Standard 6）。没填齐不让打开自动发。 |

## 一次性设置（全程用 iPhone，不用电脑）

费用：0。两种免费服务器，选一种：

1. **A. Azure for Students（不用卡，推荐学生）**（约 20 分钟）
   - Safari 打开 azure.microsoft.com/free/students › Start free › 用**学校邮箱**验证学生身份。送 USD 100，12 个月，每年可续。没绑卡，所以永远不会扣钱，额度用完只会停机。
   - 登录 portal.azure.com › 搜 “Free services” › 选 Linux Virtual Machine › Create。
   - Region 选 **Southeast Asia**；Image 选 Ubuntu Server 24.04；Size 选 **B2ats v2**（没有就 B1s，都标 free）；Authentication 选 Password，自己设一个。
   - Inbound ports 勾 **HTTP (80)、HTTPS (443)**。Disks 选 Standard SSD，大小留默认。
   - Advanced › Custom data 贴上我给你的那段（含你的管理密码）。Review + create › Create。
   - 建好后记下 Public IP，约 10 分钟后打开下面第 2 步的网址。
1. **B. Oracle 免费服务器**（要验证一张信用卡，只验证不扣钱）（约 20 分钟）
   - Safari 打开 oracle.com/cloud/free → 注册，Home Region 选 **Singapore**（以后不能改）。
   - 登录后 › Create a VM instance：Image 选 Ubuntu 24.04；Shape 选 Ampere **VM.Standard.A1.Flex**，2 OCPU / 12 GB（标着 Always Free）。
   - 展开 Advanced options › Management › 选“Paste cloud-init script”，贴上我给你的那段（含你的管理密码）。按 Create。
   - 如果显示 “Out of host capacity”（新加坡常见）：先把 Shape 改成 1 OCPU / 6 GB 再按 Create；还不行就晚上或隔天再试，多试几次。机器建好后可以再加大到 2 OCPU / 12 GB。全程不用付钱。
   - 实例页 › Subnet › Security List › Add Ingress Rules：Source 0.0.0.0/0，TCP，端口 80；再加一条 443。
   - 记下 Public IP。约 5 分钟后打开 `https://<IP 用横线>.sslip.io/admin`（IP 1.2.3.4 → `https://1-2-3-4.sslip.io/admin`）。
2. **管理 App**：在 Safari 打开上面网址 › 分享 › **加到主画面**。以后从主画面打开。首页按“开启手机提醒” › 允许。（iPhone 要 iOS 16.4 以上。）
3. **Gemini 钥匙**：Safari 打开 aistudio.google.com › Get API key › Create › 复制，贴到 App 的设置页。
4. **资料**：设置页填你的名字、REN 号码、手机、公司 E 号码、公司电话（广告规定要的）。
5. **WhatsApp**：App 首页输入你的号码 → 显示 8 位配对码 → WhatsApp › 设置 › 已连接的设备 › 连接设备 › “改用电话号码连接” → 输入配对码。房源群会自动勾选。
6. **旧记录（半年内）**：WhatsApp 连上后只会自动拿到部分旧消息，所以每个房源群做一次：群资料 › 导出聊天 › 附带媒体 › 存到“文件” → App 的“导入”页上传。超过半年的消息会自动跳过。
7. **Facebook 专页**：Safari 打开 developers.facebook.com › My Apps › Create App（Business）› 加 Facebook Login，Valid OAuth Redirect 填 `https://<你的网址>/admin/fb/callback` → 把 App ID / Secret 贴到设置页 → 按“连接专页”并选你的专页 → 首页打开“自动发”。

## 维护
- 更新代码：`sudo REPO=... ADMIN_PASSWORD=... bash /opt/affluence/app/deploy/install.sh`（.env 和数据不会被覆盖）
- 日志：`journalctl -u affluence -f`
- 数据：`/opt/affluence/data`（数据库、照片、WhatsApp 登录），每天备份到 `/opt/affluence/backups`
- 本机测试：`npm install && npm test`

## 风险
- WhatsApp 非官方连接：只读不发，风险低，但不是零。若被登出，首页重新拿配对码即可。
- Gemini 免费额度：Google 可能用免费版数据改进产品（只送房源文字，不送照片和你的私人消息）。免费额度 Google 随时可改；首页会显示今天用了多少，超过就自动换 Gemma，再不够就等明天，不会收钱。
- 客户消息提醒只看消息文字判断，不送 AI。Marketplace 买家消息在你个人 Messenger，系统看不到，只能看专页 Messenger。专页 Messenger 读取在 Facebook 开发模式下应可用，上线后要实测。
- Oracle 免费机器偶尔会被收回（长期闲置才会），本系统一直在跑，一般不会。
- 群里的房源属于公司内部资料；系统只公开没注明“不可公开”的房源，并去掉内部资料。
