<p align="center"><img src="docs/brand/mascot.webp" width="140" alt="Subtitle Scout"></p>
<h1 align="center">Subtitle Scout</h1>
<p align="center">替你给网盘/硬盘里的影片自动找字幕、核对字幕对不对、装上最合适那一份的自托管小工具。</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/JarvisHsu/subtitle-scout/actions/workflows/test.yml"><img src="https://github.com/JarvisHsu/subtitle-scout/actions/workflows/test.yml/badge.svg" alt="tests"></a>
  <a href="https://github.com/JarvisHsu/subtitle-scout/releases"><img src="https://img.shields.io/github/v/release/JarvisHsu/subtitle-scout" alt="releases"></a>
</p>

这是个人维护的衍生版，源自 [fancydirty/subtitle-scout](https://github.com/fancydirty/subtitle-scout)（AGPL-3.0）。上游 2026 年 9 月后基本停更，这里按「网盘媒体库 + 长期无人值守」的场景继续改。问题和建议请提在本仓库。**完整说明书**（含英文版、安装每一步、全部环境变量、FAQ）在 [docs/manual.md](docs/manual.md)。

## 它干什么

- **自动找字幕**：直接盯着你的媒体目录（不需要 Plex / Jellyfin / Emby / Sonarr），新片一出现就去 ASSRT、OpenSubtitles、SubDL、SubHD、Zimuku、Jimaku、r3sub 等站找字幕，判断「是不是这一集、这个版本」，合适才装。
- **认得准**：先靠 TMDB 认出「哪部片、第几季第几集」；文件名再乱（发布组、中英混排、带年份）也尽量认对，认不准就停手等人在网页里认领，不瞎猜。
- **宁可没有，也不装错**：错字幕比没字幕更糟。版本明显不对（字幕最后一句话比影片结尾早 60 秒以上、且超过片长 2%）的候选直接拒装——不过会用影片自带的内嵌字幕核对一下：内嵌字幕也在同一处结束（片尾本来就没有对白）的照常放行；同一部片同一种语言只留一份，不会重复装。
- **装完还要对时间轴**：定期抽查已装字幕和画面是否对得上，有把握的自动平移修好并留一份备份（可撤销），已经判过「偏了」的旧记录也会回头补一次；没有别的字幕可对照时，就解出一小段声音来比对。判断不了的会如实标「判断不了」，不假装验过。
- **没有中文字幕时能翻**：比如只有日文字幕，可以叫大模型逐句翻成中文（先统一术语表，再翻）。
- **网页后台**：哪部片缺字幕、哪一集在找、为什么没找到，一眼能看到；有管理员登录和 API key，脚本也能调。

<p align="center"><img src="docs/screenshots/app-detail-zh.png" width="82%" alt="后台详情页"></p>

## 怎么跑起来

准备：Docker + Docker Compose；一个放影片的目录；能上网；**必填两项**——TMDB 免费 key、一个大模型 API key（任意 OpenAI 兼容端点）。大模型别用太弱的档位（大致 `deepseek-v4-flash` 及以上）：它要连续做多步判断，太弱的模型不会报错，而是自信地认错片。

```bash
git clone https://github.com/JarvisHsu/subtitle-scout && cd subtitle-scout
mkdir -p cache && cp .env.example .env
docker compose up -d
```

1. 打开 `http://<主机IP>:8099`，先建管理员账号（第一次一定要马上设，否则局域网里谁都能抢先建）。
2. 设置页里填 TMDB、大模型、字幕源、媒体目录。**凭据只在网页里填，写进 `.env` 不生效**（都存在你自己的数据库里）。
3. 体检一下：`docker compose exec subtitle-scout node dist/cli/index.js doctor`，全绿就行。
4. 等首轮扫描跑完，之后它自己干活。

镜像 `ghcr.io/jarvishsu/subtitle-scout:latest`（本仓库 GitHub Actions 自动构建）。拉不动可以先拉 `ghcr.1ms.run/jarvishsu/subtitle-scout:latest` 再改 tag。大陆直连 TMDB 不通时，设 `TMDB_BASE_URL=https://api.tmdb.org/3` 或自建反代（模板见 [docs/tmdb-proxy-worker.js](docs/tmdb-proxy-worker.js)）。

## 现在做到哪了

- **找新片**：已上线——新片进目录后，当天的巡检里自动认片、找字幕、装好；各站翻遍都没有的，会如实标「暂时没找到」，过几天自动再找。
- **时间轴**：已上线——抽查、自动修、留备份可撤销、错版拒装、旧记录补课都在跑。边界：既没有参照字幕/内嵌字幕、声音比对也拿不准时，会显示「判断不了」（这是诚实，不是故障），并写清原因（没参考源 / 预算不够 / 证据不足 / 解码超时）；同一原因不会反复白试——判定没把握的会收口为「就这样了」，之后不再每 7 天重跑；4K 重码流太慢时按超时/预算跳过。
- **认片**：常规和花式命名都能认；认不准的会停在待确认，可以在网页里人工认领一次。
- **已知限制**：没有内建 HTTPS（公网访问请套反向代理）；国产片默认跳过（`SKIP_CHINESE_ORIGIN=true`）；中/英/日/韩支持最全，其它语言面窄一些。

## 常用设置（`.env` 只放部署相关的东西）

| 变量 | 干什么 | 默认 |
|---|---|---|
| `MEDIA_ROOTS` | 媒体目录（容器内路径） | 空（推荐在设置页用目录浏览器点选） |
| `TARGET_LANGUAGES` | 要什么语言的字幕，逗号分隔 | `zh` |
| `DASHBOARD_PORT` | 网页后台端口 | `8099` |
| `TZ` | 时区 | `Asia/Shanghai` |
| `TMDB_BASE_URL` / `TMDB_IMAGE_BASE_URL` | 大陆网络下的 TMDB 反代与图片代理 | 空 |
| `SKIP_CHINESE_ORIGIN` | 国产片跳过 | `true` |
| `VERIFY_SWEEP_ENABLED`、`VERIFY_SKIP_EMBEDDED_TIER`、`VERIFY_AUDIO_TIER`、`VERIFY_AUTO_CORRECT` | 时间轴检查的四个开关（网盘/长期无人值守建议都开） | 关 |

完整清单见 [`.env.example`](.env.example) 和 [docs/manual.md](docs/manual.md)。

## 常用命令

```bash
docker compose exec subtitle-scout node dist/cli/index.js doctor             # 体检
docker compose exec subtitle-scout node dist/cli/index.js reconcile-all      # 全库重扫重判
docker compose exec subtitle-scout node dist/cli/index.js translate-item "/media/.../ep.mkv"   # 单条翻译
docker compose exec subtitle-scout node dist/cli/index.js auth reset          # 忘记管理员密码
```

本地开发：Node ≥ 22，`npm ci` 之后 `npm run check` / `npm run build` / `npm test`（Windows 本机跑测试会有一些路径/大小写相关的平台差异失败，以 Linux CI 为准）。

## 更多文档

- 产品目标态（做到什么算数）与能力矩阵：[docs/PRODUCT.md](docs/PRODUCT.md) ・ [docs/capability-matrix.md](docs/capability-matrix.md)
- 完整说明书（安装每一步、全部环境变量、FAQ、英文原始内容）：[docs/manual.md](docs/manual.md)
- 各字幕站和大模型 key 怎么申请：[docs/GET_CREDENTIALS.md](docs/GET_CREDENTIALS.md)
- 程序处理一个文件的流程（交互架构图）：[docs/diagrams/architecture.html](docs/diagrams/architecture.html)
- 安全注意事项：[SECURITY.md](SECURITY.md)

## 致谢与许可

- 上游：[fancydirty/subtitle-scout](https://github.com/fancydirty/subtitle-scout)，设计与绝大部分代码归原作者；[LINUX DO](https://linux.do) 社区。
- 本产品使用 TMDB API，但未经 TMDB 认可或认证。
- 许可：AGPL-3.0-only，见 [LICENSE](LICENSE)。把修改版当服务给别人用时，须向用户提供源码。
