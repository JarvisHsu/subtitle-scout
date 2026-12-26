# Contributing to Subtitle Scout

[中文](./CONTRIBUTING.md)

This repository is a personally maintained fork of [fancydirty/subtitle-scout](https://github.com/fancydirty/subtitle-scout) (AGPL-3.0). Upstream has been largely inactive since September 2026; decisions here follow **this fork's deployment scenario**. Please file issues and PRs in **this** repository, not upstream.

## Workflow: issue → branch → PR → green CI → merge

Do not push to `main` directly. Open an issue first, branch from `main`, open a PR, and merge once CI is green.

```bash
git checkout main
git pull --ff-only origin main
git checkout -b fix/subtitle-read-timeout
# ...edit, test, commit, push...
git push -u origin fix/subtitle-read-timeout
```

- Branch names: `feat/xxx`, `fix/xxx`, `docs/xxx`, `chore/xxx`, `refactor/xxx`.
- Link the issue with `Closes #N` in the PR body; delete the remote branch after merge.

## Commit messages

Chinese + prefix, one thing per commit (matching the existing history):

```
fix(G-43): 修掉 needsRecheck 冷却窗误伤撤销的问题
feat(web): 覆盖格显示「这个文件正在做什么」
docs(readme): 换成自己的仓库身份
```

## Must be green before merging

Same as `.github/workflows/test.yml`:

```bash
npm ci
npm ci --prefix web
npx tsc --noEmit
npx vitest run
cd web && npx tsc --noEmit && npx vitest run
```

Run whichever side you touched; CI on Linux is the source of truth. On Windows a number of existing tests fail because POSIX paths such as `/media/...` resolve to `D:\media\...` — that is a platform difference, not a regression.

## PR checklist

1. What changed and why; state which product capability it advances (C1–C6, see `docs/PRODUCT.md`).
2. How it was verified (commands, results).
3. How do we know it works **without manual triggering**? Scheduling/self-healing changes must verify the automatic path (manual endpoints or hand-edited data are diagnosis only), and update the matching row in `docs/capability-matrix.md`.
4. Any data / deployment impact (DB schema, env vars, compose image or mounts).

### Definition of Done (capability gaps)

The maintainer / an agent is not part of the runtime; manual work never counts as done. A capability gap is done only when: (1) it fixes an automatic product capability, not one row; (2) tests/CI guard it; (3) online regression evidence comes from the automatic path; (4) `docs/capability-matrix.md` is updated.

## Documentation

- Root `README.md` is a one-page plain-language overview (for end users): update it when user-visible behavior or limits change.
- The full manual `docs/manual.md` (the original README, English + Chinese): keep both language sections in sync for install steps, env vars and FAQ changes.
- Credential flow changes: update both `docs/GET_CREDENTIALS.md` and `docs/GET_CREDENTIALS.en.md`.
- New settings: add them to the env table in `docs/manual.md` and to `.env.example`.

## License

Contributions are licensed under **AGPL-3.0-only**. This is a maintainer-led fork: contributions are welcome, scope and direction rest with the maintainer.
