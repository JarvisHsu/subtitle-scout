## 改了什么

<!-- 一句话说动机，再列改动点 -->

- 补的是哪条产品能力（C1–C6，见 `docs/PRODUCT.md`）：
- 不手动触发的话，怎么证明它自己会成立（自动路径）：<!-- 调度/自愈类必须写；手动接口/手工改库只能算排查 -->
- `docs/capability-matrix.md` 是否已更新：

## 怎么验证的

- [ ] 后端：`npx tsc --noEmit` + `npx vitest run`
- [ ] 前端：`cd web && npx tsc --noEmit && npx vitest run`（改了 `web/` 才需要）
- [ ] 本地 / 冒烟（如有，贴结果）

## 影响面

- [ ] 改到数据库 schema / 迁移
- [ ] 改到环境变量 / compose / 镜像
- [ ] 改到对外文档（README 中英已同步）

## 关联 issue

Closes #
