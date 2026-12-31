# Rulesets and Release Environment

- `main.json`: PR-only merges (`merge` / `squash`), deletion & force-push blocked, required checks:
  `conformance / ci`, `ci / ci`, `docs / ci`, `smoke / ci`, `audit`, `commits`.
- `release-tags.json`: restricts creation/update/deletion of `refs/tags/v*` to admins.
- `v-tag-immutability.json`: blocks deletion, update, and non-fast-forward on `refs/tags/v*` with
  zero bypass actors.
- `npm` environment (dev-stage): custom tag policy `v*.*.*` only, no required reviewers yet.
  Before GA, run `.github/rulesets/apply.sh --ga <reviewer1> <reviewer2>` and clear "Allow
  administrators to bypass configured protection rules" in Settings -> Environments -> `npm`.
