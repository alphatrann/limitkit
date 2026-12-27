---
name: limitkit-release
description: Ship a finished LimitKit change - add a changeset, commit, push, and draft a PR. Use once limitkit-impl's build/typecheck/test loop is green and the change is ready to go out for review.
---

# limitkit-release

Takes a finished change to an open PR. It never merges, publishes, or bumps versions.

## 1. Check what you're shipping

- Read `git status` and the full diff. Leave unrelated changes out, along with debug code and comments that only narrate the code.
- You need a green run on this exact diff. If you don't have one, run step 5 of `limitkit-impl`. CI runs lint, typecheck, build, and test on every PR.
- Look outside the diff. Use the blast radius table in `limitkit-plan` to confirm that every package the change reaches was updated or is safe, and name the test that shows it.

## 2. Add a changeset

`yarn changeset` is interactive, so write `.changeset/<short-kebab-name>.md` yourself:

```markdown
---
'@limitkit/<pkg>': <bump>
---

<What changed for someone using the package, and what they need to do about it.>
```

- `minor` for a backwards-compatible feature, `patch` for a fix, `major` for a breaking change to the public API.
- List every published package whose behavior changes. Changesets doesn't bump a dependent whose version range still covers the new release, so nothing adds it for you.
- `@limitkit/http` is private. When it changes, list `@limitkit/express` and `@limitkit/nest`, since they ship its code.
- Skip `examples/`, and skip the changeset entirely for changes that don't reach a published package, such as docs outside a package or `.claude/`.
- Say so if stored keys change, because live counters reset once on upgrade.
- For the house style, read the entries in `packages/core/CHANGELOG.md`.

## 3. Commit

- Work on a branch, never on `master`. Names look like `feat/postgres-store`.
- Use the repo's prefixes: `feat:`, `fix:`, `docs:`, `test:`, `chore:`, with an optional scope such as `feat(core):`.
- Stage files by name, not with `git add -A`.
- Split the work so each commit passes on its own. A bug's regression test goes in the same commit as its fix.

## 4. Push and open a PR

Pushing and opening a PR are public. Confirm with the user first unless they already asked for them.

```bash
git push -u origin <branch>
gh pr create --title "<type>: <summary>" --body-file <file>
```

Keep the body to a one-minute read, and drop any empty section:

- **Why**: the problem, with `Closes #<n>` if there's an issue.
- **What changed**: behavior first, then the notable code.
- **Blast radius**: what else this could affect, and why it's safe.
- **Verification**: the commands you ran and their results. List anything you couldn't run.

Never force-push, skip hooks with `--no-verify`, or merge the PR. If a check fails, fix the cause or report it.

## 5. Leave versions alone

A feature PR only carries its changeset file. After it merges, `.github/workflows/release.yml` opens or updates a "chore: version packages" PR that bumps versions and writes each `CHANGELOG.md`. Merging that PR publishes to npm. Run `yarn version-packages` locally only if the user asks you to cut a release by hand.
