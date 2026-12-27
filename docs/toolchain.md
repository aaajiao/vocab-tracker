# Toolchain and compatibility

The repository pins direct dependencies and commits `bun.lock`. Use Bun 1.4.5 and `bun install --frozen-lockfile` for repeatable installs. Node.js 24 is the deployment target, with 24.24.0 as the minimum security version (`engines.node`: `>=24.24.0 <25`). `.nvmrc` and `.node-version` select that baseline for local Node tooling; the host's global Node version is independent and should not be changed as part of a repository upgrade.

The baseline includes the [December 9, 2026 Node.js security fixes](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases). Vercel manages patch versions within Node 24; the repository settings alone do not prove that a deployed function has received the patch. The build prints its Node version, and `api/learning.ts` logs `[runtime] node=...` once when a Vercel instance loads. Verify the deployment-scoped function logs separately; an `OPTIONS /api/v1/me` request returns 405 before authentication or database access.

## TypeScript

- `@typescript/native` aliases `typescript@7.1.2` and provides the default `tsc` executable.
- `typescript` aliases `@typescript/typescript6@6.0.2`. Its API entry re-exports `@typescript/old`, locked to the real `typescript@6.0.3` implementation. The wrapper version and underlying compiler version are different.
- `bun run typecheck` uses TypeScript 7. `bun run typecheck:compat` uses `tsc6` and verifies compatibility with consumers of the previous compiler API.
- `tsconfig.json` explicitly declares its root and Node/Bun/Vite types, and checks app, server, API, scripts, database tests, the Codex CLI implementation, and Vite/Vitest configuration. Codex behavior tests run separately with Bun.

Do not replace the compatibility package with native TypeScript solely because a frontend build succeeds. Vercel's Node builder and other tooling may load `typescript` programmatically. Validate that `require('typescript')` exposes real `createProgram`, `transpileModule`, and `sys.readFile` functions, then check the actual Vercel build and function smoke tests when changing compilers.

The official [TypeScript 7 announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/) documents this side-by-side setup. Vite 8's bundler and plugin migration is covered in the [Vite migration guide](https://vite.dev/guide/migration).

## Local development access

Vite binds to `127.0.0.1` by default. To test from a phone or container explicitly enable LAN binding; list any custom hostnames that should be accepted:

```sh
VITE_DEV_LAN=1 VITE_DEV_ALLOWED_HOSTS=vocab.local bun run dev
```

The custom hostname list is comma-separated. Vite's normal localhost/IP rules still apply; `allowedHosts: true` is not used. The OpenAI development proxy validates HTTPS certificates.

## Upgrade policy

- Take releases that have been public for at least three days. `minimumReleaseAge` in `bunfig.toml` enforces this whenever versions are resolved; it does not affect `--frozen-lockfile` installs. Make an exception only for a security fix that this app needs sooner.
- Read the upstream release notes for everything that changed. Upstream may ship a behavior change as a fix: supabase-js 2.119 changed what `signOut()` does offline.
- Set direct versions in `package.json`, then run `bun update` so transitive packages move too. Do not delete `bun.lock`: a regenerated file gets `lockfileVersion: 2`, while an update in place keeps version 1. Vercel ignores `packageManager` for Bun and picks its Bun version from the lockfile version (1 installs with Bun 1.3, 2 with Bun 1.4), and Bun 1.3 cannot read version 2.
- Bun is only used for local work, so take a new minor version once its behavior changes have been checked against `server/dev.ts` and `tests/codex`. Bun 1.5 makes `Bun.serve()` default to production mode. `@types/bun` follows the pinned Bun version.
- Keep `--force` in the `installCommand` of `vercel.json`. Vercel restores `node_modules` from the previous build of the same branch, and Bun 1.3 loses nested packages when it upgrades that folder with an empty download cache; the build then fails with `No "exports" main defined in .../estree-walker/package.json`.
- Write `minimumReleaseAge` as a number of seconds; Bun 1.3 on Vercel rejects strings such as `"3d"`.
- Keep `@types/node` on 24.x, matching the deployment runtime, and `typescript` on the TypeScript 6 compatibility package.
- When a Node.js 24 security release appears, raise the baseline in `engines.node`, `.nvmrc`, `.node-version` and this document.

## Security checks

- `bun audit` is the source of truth for advisories. GitHub's dependency graph reads `package.json` but not `bun.lock`, so its alerts cover direct dependencies only.
- Also ask the [OSV database](https://osv.dev) about every locked version, and npm whether each one still exists. OSV lists malicious packages (`MAL-` entries), and npm withdraws them, which breaks the next install. A hit in either is a finding even when `bun audit` is quiet.
- `bun audit --prod` lists what the app and the API install at runtime. Keep it at zero. Workbox is a development dependency whose runtime parts and their dependency `idb` still ship in the service worker, so treat `idb` and every `workbox-*` advisory except `workbox-build` as production ones.
- `bun audit fix` makes the smallest fix the dependents' ranges allow and keeps `lockfileVersion: 1`. It ignores `minimumReleaseAge` for the vulnerable packages and marks them `newer than --minimum-release-age`. Take such a version right away for a production dependency or a high or critical advisory; otherwise wait until it is three days old. If something the fixed package needs is also too new, the command fails without changing the lockfile; allow that package by its exact name in `minimumReleaseAgeExcludes`, and remove the entry before merging.
- Accept an advisory only when no compatible release fixes it and the package stays out of the browser bundle and the API function. Record it in [the dependency assessment](dependency-assessment.md) with the next dependency change. Note which package version blocks the fix, and look at the advisory again as soon as that package has a newer release.
- GitHub lists Dependabot security updates as [not supported for Bun](https://docs.github.com/en/code-security/reference/supply-chain-security/supported-ecosystems-and-repositories), so leave that repository setting off. Other Bun projects report security PRs that change `package.json` without `bun.lock`, which a frozen install rejects. Security fixes come from the checks above.

## Dependabot

- `.github/dependabot.yml` asks for version updates every Monday at 06:00 Europe/Berlin: one PR for minor and patch releases, one for major releases. Its cooldown matches `minimumReleaseAge`.
- Treat its PRs as proposals. It updates direct dependencies only, skips npm aliases (`typescript` and `@typescript/native`), and does not touch `packageManager`, the Node baseline or the documents. Take the versions into the weekly update PR, run the upgrade checks there and merge that one. Dependabot closes its own PR once `main` has the versions; close it by hand if it is still open after the next Monday run.
- It ignores new majors of `@types/node`, which follows the deployment runtime, and all of `@types/bun`, which follows the pinned Bun version.
- `vercel.json` turns off preview deployments for `dependabot/**` branches, because a failed preview sends the owner an email.
- Checks still run from the maintainer's own environment. The repository has no GitHub Actions workflow on purpose; the Dependabot runs listed under Actions are GitHub's own.

## Upgrade checks

Run type checks, `bun run test:all`, `bun run build`, and `bun audit`. Check offline startup and Service Worker replacement after changing Vite, Tailwind, or Workbox. Test production API behavior under the Vercel Node runtime separately from local Bun execution. Before pushing, install once with the Bun version Vercel uses on top of the `node_modules` of `main`, run `vercel build`, and load the built API function: Vercel restores that folder, a failed preview sends the owner an email, and a green build does not prove that the function starts. After merging, confirm the production deployment and load the site; if it is broken, revert first and investigate afterwards. Fix vulnerable transitive dependencies through compatible upstream releases; do not force broad major-version overrides to silence audit output.
