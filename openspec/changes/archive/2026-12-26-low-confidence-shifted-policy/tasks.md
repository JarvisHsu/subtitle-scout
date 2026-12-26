# Tasks: low-confidence-shifted-policy (#44 / C5)

- [x] 1.1 `autoCorrect.ts`：门槛对齐（300 / 500 / 0.45 / 0.55+0.15）与注释更新
- [x] 1.2 `autoCorrect.ts`：低置信 audio shifted 自动降级 unverifiable（日志/哈希/details）
- [x] 1.3 `db.ts`：迁移 v51 清空旧 shifted 评估标记（schema 47→48）
- [x] 2.1 更新 `autoCorrect.test.ts` 门槛/边界用例 + 694/658 实案 + 降级用例
- [x] 2.2 更新 `db.test.ts` schema 断言（'48'、MIGRATIONS 48）
- [x] 3.1 `docs/PRODUCT.md` C5 口径、`docs/capability-matrix.md` C5 行
- [x] 3.2 `tsc` + 相关 vitest + 全量基线
- [ ] 4.1 归档随 PR；PR 合流；发布部署
- [ ] 4.2 线上回归：不手工触发，下一轮 sweep 自动补课 694/658 → aligned 或降 unverifiable；全库 shifted 读数
