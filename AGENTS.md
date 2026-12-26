# AGENTS.md

Subtitle Scout is a self-hosted subtitle automation daemon: it scans media library
roots, identifies files via TMDB, finds/verifies/installs matching subtitles, and ships
with a web dashboard (default port 8099).

This repository is a **personally maintained fork** of
[fancydirty/subtitle-scout](https://github.com/fancydirty/subtitle-scout) (AGPL-3.0).
File issues and PRs in **this** repository. Do not open PRs against upstream unless the
user explicitly asks for it.

- **If the user asks you to deploy, configure, or troubleshoot a Subtitle Scout
  instance**, read and follow `skills/subtitle-scout-wizard/SKILL.md` — it covers the
  full deployment/configuration/debugging workflow and the container's HTTP API.
- **Before changing product behavior, read `docs/PRODUCT.md` (the target state: six product capabilities C1–C6 and what "done" means) and `docs/capability-matrix.md` (current readings, status, gap issues).**
- For a plain-language product overview and quick start, see `README.md` (one page). The full manual (English + Chinese, all settings, FAQ) is `docs/manual.md`.
- For working on the codebase itself, see `CONTRIBUTING.md` (workflow, tests, commit style).

## Non-negotiables

- Never commit real credentials, API keys, tokens, or personal media paths. Credentials
  live in the app's SQLite (`settings` table) or a server-side `.env`, never in docs,
  issues, commits, or PR descriptions.
- Before merging any code change, run both sides of CI and make them green:
  `npx tsc --noEmit`, `npx vitest run`, and in `web/`: `npx tsc --noEmit`, `npx vitest run`
  (Linux CI is the source of truth; some Windows-local path tests fail by design).
- Keep the bilingual docs in sync (`docs/manual.md` English + Chinese sections; `docs/GET_CREDENTIALS*.md`). The root `README.md` is a plain-language one-pager, not a bilingual mirror.
- Comments in this repo explain *why* (decision records, incidents, traps) — preserve or
  update them; never leave a comment that contradicts the code.
- Issue → branch → PR (`Closes #N`) → green CI → merge. Do not push to `main` directly.

## Definition of Done (product-capability rule, 2026-12-26)

The maintainer / an agent is **not** part of the runtime. Manual operations (ad-hoc fetch,
hand-editing the DB, deleting files one by one, asking a human to decide a single item) are
only for diagnosis/evidence — they never count as a fix. A capability gap is only "done" when
all four hold:

1. It fixes a **product capability** (automatic path — no human/agent in the loop), not one row;
2. Unit/CI tests guard it (a regression turns CI red);
3. Online regression evidence comes from the **automatic path** (testing a manual endpoint or
   hand-edited data is not enough);
4. `docs/capability-matrix.md` row is updated (reading, status, issue link).

PRs must answer both: "which capability (C1–C6) does this advance?" and "how do we know it
works without manual triggering?" — see `.github/pull_request_template.md`.
