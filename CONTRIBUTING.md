# 贡献指南

[English](./CONTRIBUTING.en.md)

本仓库是 [fancydirty/subtitle-scout](https://github.com/fancydirty/subtitle-scout) 的个人维护衍生版（AGPL-3.0）。上游自 2026-09 起基本停更，这里的取舍以**本仓库的部署场景**为准。**issue 与 PR 请提到本仓库**，不要打扰原作者。

## 一、流程：issue → 分支 → PR → CI 绿 → 合并

**不直接向 `main` 推送。** 所有改动先开 issue（背景 / 期望 / 验收标准），再从 `main` 拉一条分支，提 PR，CI 全绿后合并。

```bash
git checkout main
git pull --ff-only origin main
git checkout -b fix/subtitle-read-timeout
# …改代码 → 自测 → 提交 → 推送…
git push -u origin fix/subtitle-read-timeout
```

- 分支命名：`feat/xxx`、`fix/xxx`、`docs/xxx`、`chore/xxx`、`refactor/xxx`；`xxx` 用短横线连接的英文短语。
- PR 描述里写 `Closes #N` 关联 issue；合并后删除远端分支。
- `main` 是稳定线；`dev` 如存在只作为临时集成分支，最终都落到 `main` 的 PR。

## 二、提交信息

沿用仓库现有风格：**中文 + 前缀**，一次提交只做一件事。

```
fix(G-43): 修掉 needsRecheck 冷却窗误伤撤销的问题
feat(web): 覆盖格显示「这个文件正在做什么」
docs(readme): 换成自己的仓库身份
```

前缀用 `fix` / `feat` / `docs` / `chore` / `perf` / `test` / `refactor`；括号内写范围或编号（`web` / `daemon` / `verify` / `G-xx` 等）。

## 三、合并前必须全绿

后端与前端各自一套（与 `.github/workflows/test.yml` 完全一致）：

```bash
npm ci
npm ci --prefix web
npx tsc --noEmit
npx vitest run
cd web && npx tsc --noEmit && npx vitest run
```

- 改了哪个包就跑哪边；两边都碰就都跑。**以 Linux CI 的结果为准。**
- 在 Windows 本地跑全量测试时，有一批用例把 `/media/...` 这类 POSIX 路径交给 `path.resolve`，会被解析成 `D:\media\...` 而失败——属于平台差异，不是回归。本地可只跑你改到的测试文件。
- 用例数只增不减；确实要删，在 PR 里说明原因。

## 四、PR 要求

1. **改了什么**：一句话交代动机，再列改动点；并写明**补的是哪条产品能力（C1–C6，见 `docs/PRODUCT.md`）**。
2. **怎么验证的**：贴命令与结果（哪几套测试、是否额外冒烟）。
3. **不手动触发的话，怎么证明它自己会成立**：调度/自愈类改动必须验证自动路径（手动接口或手工改库只能算排查，不算回归）；并更新 `docs/capability-matrix.md` 对应行。
4. **是否影响数据 / 部署**：有没有改数据库 schema、环境变量、compose 镜像或挂载。

### Definition of Done（能力缺口）

维护者 / Agent 不是运行时的一部分；手工操作不算完成。一个能力缺口只有同时满足以下四条才算完成：

1. 修的是**产品自动能力**（无人/无 Agent 介入的路径），不是某一条数据；
2. 有单测 / CI 守住，改回去会红；
3. 线上回归证据来自自动路径；
4. `docs/capability-matrix.md` 已更新（读数、状态、issue 链接）。

## 五、文档

- 根目录 `README.md` 是一页大白话（面向使用者）：用户能看到的行为/边界有变化时顺手改它。
- 完整说明书 `docs/manual.md`（原 README 全文，中英两段）：涉及安装步骤、环境变量、FAQ 的变化要中英两段同步改。
- 凭据流程变更：`docs/GET_CREDENTIALS.md` 与 `docs/GET_CREDENTIALS.en.md` 同步改。
- 新配置项：写进 `docs/manual.md` 的环境变量表与 `.env.example`。

## 六、代码风格

- TypeScript strict mode；提交前跑 `npx tsc --noEmit`。
- 仓库没有 Prettier / ESLint / format 脚本——照改动附近的既有写法来。
- 测试文件与被测源码同目录，命名 `*.test.ts`（前端 `.test.tsx`）。
- 这个仓库的注释习惯是**写明「为什么」**（尤其是反直觉的裁决与踩过的坑），改动时保留/更新注释，不要留与代码不符的旧注释。

## License

By contributing, you agree that your contributions will be licensed under the **AGPL-3.0-only** license.

本项目为个人主导维护：贡献欢迎，但功能取舍与方向由维护者裁定。
