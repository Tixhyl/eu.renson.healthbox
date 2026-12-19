# Branches and versions

## One version line for the whole app

Homey has one store listing and one test channel for `eu.renson.healthbox`.
Every build you upload needs a new, higher version, no matter which branch it
comes from. So:

- **Each branch gets its own minor line.** A branch keeps that minor number and
  raises only the patch for every new test build (1.6.0, 1.6.1, 1.6.2 …).
- **Never reuse a version**, not even for a build that was never released.
- **Tag every build you upload**: `git tag v1.6.2 <commit>`, then
  `git push origin v1.6.2`. The tag tells you which commit a diagnostics report
  came from. The app log starts with `Renson app v1.6.2 started`.
- **Write a `.homeychangelog.json` entry** for every version.

## Branches

| Branch | Based on | Versions | Purpose | Status |
| --- | --- | --- | --- | --- |
| `master` | – | 1.5.5 (live) | What is in the Homey App Store. Only changed through pull requests. | live |
| `fix/flux-boost-timer` | `master` @ 1.7.0 (`b9791fd`) | 1.7.1 – 1.7.2 | Flux: timers that end on time, maximum card, speeds kept within the limits of the unit | to be tested by the Flux tester |
| `feature/renson-flux` | `master` @ 1.5.5 (`63fc8cf`) | 1.6.x | New Renson Flux driver | merged into `master` |
| `feature/healthbox-rework` | `master` @ 1.5.5 (`63fc8cf`) | 1.7.0 | Healthbox: device settings, IP recovery, fixes | merged into `master` |
| `v2/rewrite` | `master` @ 1.5.1 | – | Old experiment (separate `healthbox-30-2` driver) | parked, not merged |
| `feature/beta_release`, `feature/endura`, `feature/extra_properties` | – | – | Already merged into `master` | can be deleted |

Keep this table up to date when you start or merge a branch.

## The test channel is shared

There is only one test channel, so a test build from one branch replaces the
build the tester has. While the Flux tester is on 1.6.x:

- **Don't publish another branch to the test channel.** That build has no Flux
  driver, so the tester's Flux devices would stop working. Test other branches
  on your own Homey with `homey app run` (or `homey app install`).
- **Before a live release from `master`**, merge `master` into
  `feature/renson-flux` and publish a new Flux test build with a higher version.
  That way the tester never updates to a build without the Flux driver.

## Releasing

1. Open a pull request from the feature branch into `master`. Merge it after
   testing.
2. Run `homey app publish` on `master`. Keep the version when it asks (the
   branch already set it), or raise only the patch.
3. Commit what the publish changed (`app.json`, `.homeybuild`, changelog). Its
   own git commit fails because of the space in the folder path. Then tag the
   version and push the commit and the tag.
4. Merge `master` into every open feature branch. Afterwards, regenerate
   `app.json` with `homey app validate` instead of merging it by hand.

A feature branch that lands in `master` after another one keeps its own minor
line. If the Healthbox rework ships first as 1.7.0, Flux later ships as 1.8.0
(its test builds stay 1.6.x until then).
