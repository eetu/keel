# Development

[CLAUDE.md](../CLAUDE.md) holds the rules, the reasons behind them and the
traps, and is worth reading before a larger change. This page covers the layout,
the tests, publishing and what is planned.

## How the repository is organised

| Path                    | What it holds                                                              |
| ----------------------- | -------------------------------------------------------------------------- |
| `src/config/keel.ts`    | The system itself, with its packages, hardening and firewall               |
| `src/config/`           | The service catalogs, the types and the memory profiles, all as plain data |
| `src/config/templates/` | Constructors for entries with a shape in common, such as `houseApp`        |
| `src/adapters/`         | One module for each product that needs special handling, such as Traefik   |
| `src/render/`           | Functions from configuration to files, with no I/O                         |
| `src/cli/`              | The `render`, `spec` and `card-config` commands                            |
| `src/infra/`            | The Pulumi program                                                         |
| `image/`                | Building, checking and booting the image and the cards                     |
| `scripts/`              | The Pulumi wrappers and maintenance scripts                                |
| `tests/`                | Render tests, with the rendered files as snapshots                         |
| `tests/integration/`    | Tests of the deploy code against a booted image                            |

Files are rendered and never written by hand. A service's container unit, route,
DNS name, memory limit and firewall rule all come from its entry, so adding one
doesn't touch any other list. Rendering is a pure function, which means that a
test can check the result in milliseconds. One of those tests keeps every
address, domain and host name out of the image.

`installation.ts` and `services.local.ts` are gitignored because they describe
one household. CI builds from the example files beside them. The image is
rendered from committed files alone, with one catch. Rendering needs a service
catalog to add up memory limits, so `services.local.ts` has to exist. A local
entry can't change the image, and a test fails if one tries to.

## Build and test

```sh
yarn validate                 # types, lint and render tests
yarn render                   # write the image's files to build/root/
image/build.sh                # render, and build the image as keel:latest
image/test.sh keel:latest     # check the image in a container
yarn test:integration         # run the deploy code against a booted image
image/qemu-test.sh            # boot a disk image in QEMU
```

Run `yarn validate` before you push. Copy the two example files first, as in
[Getting started](getting-started.md#1-install-and-describe-your-setup), because
nothing runs without them.

There are five levels of tests, and the first four need no Pi:

1. **Render tests** (`yarn test`) compare every file in the image with a
   snapshot and check rules, such as no two services sharing a port.
2. **Image tests** (`image/test.sh`) lint the image, the units, the ssh settings
   and the firewall in a container. They also boot the image under podman with a
   made-up `keel.conf` and run its self-test.
3. **Integration tests** (`yarn test:integration`) create, change and delete
   files and units on an image booted under podman.
4. **Boot tests** (`image/qemu-test.sh`) boot a disk image with a real kernel
   and bootloader.
5. **Hardware.** Use a real board, with a card you can swap back.

Read every snapshot diff. A change in `tests/image.test.ts` means a new image
and a reboot of every board, and a change in `golden.test.ts`, or in your
gitignored `golden.local.test.ts`, restarts a service. When nothing should have
changed, run `CI=true yarn test`. Without `CI`, vitest writes snapshots for new
files instead of failing on them.

## Publishing

`.github/workflows/image.yml` builds the image on ARM runners, tests it and
pushes it to `ghcr.io/<owner>/keel`, as `:latest` and as `:sha-<commit>` with
the first 12 characters of the commit. That happens on every change to `main`
and once a week, on Wednesday. Pull requests only run the render tests.

The image holds no secret, address or host name, so it is the same for every
board and safe to publish.

### Publishing from a fork

The workflow publishes to the fork's owner. GitHub creates a new package as
private, so make it public once, in the package's settings. Boards fetch it
without logging in, and a private package stops their updates.

## Dependency updates

[Renovate](https://docs.renovatebot.com/) runs every Monday, before the weekly
image build. It updates the base image, the pinned service images, GitHub
Actions and the npm packages, including Yarn itself.

Pull requests from Renovate merge on their own once the tests pass. What makes
them wait for the tests is a GitHub ruleset on `main` that requires the `render
tests` check, and that ruleset isn't part of the repository.

> [!WARNING]
> Set up the ruleset before you let Renovate run on a fork. Without it, updates
> still merge, and they merge before any test has finished.

Renovate needs a repository secret, `RENOVATE_TOKEN`. Use a classic token with
the `repo` and `workflow` scopes, or a fine-grained one for the repository with
read and write access to commit statuses, contents, issues, pull requests and
workflows. `GITHUB_TOKEN` doesn't work, because GitHub doesn't run workflows on
pull requests that it opens.

Without access to commit statuses, Renovate stops at its first new branch and
the run still shows as successful. Its log then says `Repository has changed
during renovation - aborting`.

Renovate can't reach the images pinned in `services.local.ts`. `yarn update`
covers those.

## Replacing a product

| To replace                      | Change                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Cloudflare                      | `dnsChallenge` in `src/adapters/traefik.ts`, its credential, and the `@pulumi/cloudflare` provider for the records |
| 1Password                       | `src/infra/vault.ts`, which every secret is read through                                                           |
| Traefik, Kanidm or oauth2-proxy | Its module in `src/adapters/`, with another value of `ProxyRole`, `IdentityRole` or `GateRole`                     |

## Planned

- **Monitoring from outside the board.** A board that loses power or network
  can't report it, so a check has to run somewhere else. Disk and memory use
  over time belong to the same work.
- **NetBird's login through the deploy.** The NetBird server's client in Kanidm
  is still registered by hand, because its redirect address differs from the
  other services' and with a wrong one nobody can sign in to the mesh. It
  becomes an `oidcClient` once the address has been read off a working login.
- **A smaller `installation.ts`.** Every block is required today, so a setup
  without backups or a NAS still fills in `backup`. The blocks should be
  required only when a board uses them.
- **A second proxy or identity provider.** The roles are meant to make products
  replaceable, and only a second implementation would prove it. Caddy is the
  candidate for the proxy. Its admin API would let Pulumi read routes back, but
  the Cloudflare DNS module needs a custom `xcaddy` build. The work waits until
  the boards have been migrated.
- **The booted image as part of the deploy.** Pulumi doesn't record which image
  each board runs.
