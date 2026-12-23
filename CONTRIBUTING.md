# Contributing

## Setup

```sh
pnpm install
```

## Development

The published package only talks to the production API. When you run the CLI from source (`pnpm dev`, or `tsx src/cli.ts`), it keeps the URL overrides: `SPLITS_API_URL`, `auth login --api-url` and the URL saved with each workspace.

You can run locally via `tsx`
```sh
export SPLITS_API_KEY="<your_api_key>"
export SPLITS_API_URL="http://localhost:8080"

# Run locally via tsx
pnpm dev accounts list
pnpm dev transactions list --limit 5
```

Or add it as a server in your Claude settings.json
```json
{
  "mcpServers": {
    "splits-dev": {
      "command": "npx",
      "args": [
        "tsx",
        "<your splits-cli repo location>/src/cli.ts"
      ],
      "env": {
        "SPLITS_API_KEY": "<your_api_key",
        "SPLITS_API_URL": "http://localhost:8080"
      }
    }
  }
}
```

## Build

```sh
pnpm build        # non-prod build: keeps the URL overrides
pnpm build:prod   # prod build: production API only; prepublishOnly runs this
```

## Release

A release is one merged PR that bumps the version. The `Release` workflow (`.github/workflows/release.yaml`) does the rest, and a maintainer approves the package on npm before it goes live.

1. Bump the version and open a PR with that change:

   ```sh
   npm version patch --no-git-tag-version   # or minor, major
   ```

   This updates `package.json` and the versions in `server.json`. Leave the tag to the workflow.

2. Merge the PR. The workflow runs the tests, builds the prod package and stages it on npm. Nothing is public yet.
3. Approve the staged version on [npmjs.com](https://www.npmjs.com) with 2FA:
   - Open the `Release` run for the version bump's merge commit from the Actions tab. It should be a `push` on `main`.
   - Open **Staged Packages** on npmjs.com. Approve only if the SHASUM there equals the one in that run's summary.
   - Reject it if you didn't expect a release, or if the run's stage step failed.

   A matching SHASUM shows the staged package is the one that run built from that commit. It doesn't show the code is good. The run's "Changes since" link lists the source changes since the last version on npm.

   To check the contents too, build the package yourself from a clean checkout of that commit. The SHASUM should equal the staged one:

   ```sh
   pnpm install --frozen-lockfile && pnpm build:prod
   shasum "$(npm pack --silent)"
   ```
4. The workflow then publishes `server.json` to the [MCP Registry](https://registry.modelcontextprotocol.io) (the server is listed as `io.github.0xSplits/splits-cli`), pushes the `mcp:vX.Y.Z` image and creates the `vX.Y.Z` tag.

The workflow waits 60 minutes for the approval. If it times out, approve the version, then choose **Re-run failed jobs** on the run.

Preview what will be published:

```sh
npm pack --dry-run
```

### When a release fails

- **A job failed:** choose **Re-run failed jobs** on the run. Finished jobs are not repeated, and a version already on npm or in the registry is skipped. Don't use **Re-run all jobs** while a version is staged and not yet approved.
- **The fix needs a new commit:** cancel the old run if it is still waiting, and reject the staged version on npmjs.com if it isn't approved yet. Merge the fix, then start the workflow from the Actions tab on `main`. If the version was already approved, the image and tag come from the new commit, not the one on npm.
- **The stage step fails to authenticate:** check the trusted publisher on npmjs.com. A new one expires unless it publishes within 2 days. Delete it, create it again, then re-run the failed jobs.
- Don't push `v*.*.*` tags by hand. The tag marks a finished release, and the workflow stops when it finds a tag for a version that isn't on npm. Only a repo admin can move or delete a `v*` tag.

### How publishing is authorized

No npm or registry tokens are stored. Both publishes use GitHub's OIDC identity for the workflow run. The image push still uses the AWS secrets in the repo settings.

- **npm trusted publisher:** set on the package to this repo, workflow `release.yaml`, environment `release`, allowed to stage only.
- **`release` environment:** set in the repo settings to deploy only from `main`. Without that rule, a copy of the workflow on any branch could stage a package.
- **npm publishing access:** the package should be set to "Require two-factor authentication and disallow tokens", so a token can't publish. A maintainer with 2FA still can, which is what releasing by hand uses.
- **MCP Registry:** `mcp-publisher login github-oidc` grants the `io.github.0xSplits/*` namespace to workflows in this org.

### Releasing by hand

If the workflow can't run, a maintainer with publish rights on npm can release from a clean, up-to-date `main` at the version-bump commit. A release made this way has no provenance on npm.

1. `pnpm install --frozen-lockfile`, then `pnpm publish --access public`. The `prepublishOnly` script refuses to publish while `server.json` and `package.json` have different versions, then runs `pnpm build:prod`.
2. `git tag vX.Y.Z && git push origin vX.Y.Z`, which builds the image.
3. As an 0xSplits org Owner, run `mcp-publisher login github --token <PAT>` with a classic PAT that has `read:org`, then `mcp-publisher publish`.
