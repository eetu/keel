# Configuration reference

- [Installation](#installation), the settings in `src/config/installation.ts`
- [Vault fields](#vault-fields)
- [Commands](#commands)
- [Schedules](#schedules)
- [Memory](#memory)

The fields of a service entry are documented where they are defined, as
`ServiceSpec` in `src/config/spec.ts`. The keys of `keel.conf` are on the [cards
page](cards.md#keelconf).

## Installation

`src/config/installation.ts` exports one `INSTALLATION` object. Every field is
required unless the table says otherwise, even when nothing uses it yet.

| Field                     | What it holds                                                                                         |
| ------------------------- | ----------------------------------------------------------------------------------------------------- |
| `vault`                   | The 1Password vault with the secrets                                                                  |
| `network.domain`          | The domain, as `example.com`                                                                          |
| `network.lanCidr`         | The local network's range                                                                             |
| `network.lanAddress`      | Address of the board that runs the proxy. Every service's DNS record points at it                     |
| `mesh.v4`, `mesh.v6`      | The NetBird ranges. Generate a `v6` range instead of copying the example's                            |
| `mesh.stunPort`           | UDP port for the NetBird server, forwarded by the router                                              |
| `mesh.agentWireguardPort` | The board's WireGuard port, or `null` to send all mesh traffic through the relay                      |
| `smtp`                    | `host`, `port` and `security` of the mail relay, where `security` is `starttls`, `force_tls` or `off` |
| `publicHosts`             | Subdomains open to the internet                                                                       |
| `signInDays`              | Optional. Days a login lasts, for every account and app. Kanidm's own is one                          |
| `records`                 | Optional. Other records in the zone, such as a mail provider's MX and SPF                             |
| `alerts`                  | Optional. The ntfy server's `url` and the `topic` for [alerts](operations.md#alerts)                  |
| `backup`                  | The [share for backups](#shares)                                                                      |
| `shares`                  | The [NAS shares](#shares) services can use, or an empty list                                          |
| `hosts`                   | The [boards](#boards)                                                                                 |

> [!WARNING]
> A name in `publicHosts` loses the allowlist and opens port 443 to the
> internet. The NetBird server needs it, so that a device can join from
> anywhere. There is almost never a reason to add another.

The ranges in `network` and `mesh` also go on each board's card. If you change
them, change the [`keel.conf`](cards.md#keelconf) of every board as well.

### Boards

Each key under `hosts` is a board's name, its Pulumi stack and its ssh alias.

| Field          | What it holds                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------- |
| `ramMb`        | The board's memory in MiB, which decides its [memory profile](#memory)                                        |
| `ageRecipient` | The public half of the board's key. A board without one can't receive secrets                                 |
| `adminKeys`    | Public ssh keys that may log in. `yarn card-config` fails without one                                         |
| `services`     | Names of the services the board runs. Everything in the catalog if left out                                   |
| `address`      | The board's address on the local network. Needed when it serves web pages but the proxy runs on another board |
| `backup`       | `true` to make [nightly backups](operations.md#backups)                                                       |

### Shares

`backup` takes `host`, `share`, `repoDir` and `mountOptions`. Each entry in
`shares` takes these:

| Field          | What it holds                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `mountpoint`   | Where the share is mounted, under `/var/mnt`. Use letters, digits, `_`, `.` and `:`, but no dash or space |
| `host`         | The NAS, as an address or a name. The board looks up a NetBIOS name again every five minutes              |
| `share`        | The share's name on the NAS                                                                               |
| `mountOptions` | CIFS options such as `vers=3.1.1,sec=ntlmsspi`. Logins, `ro` and `rw` are refused here                    |
| `readOnly`     | `true` to mount it read-only, with the read-only login                                                    |

A board mounts a share only when one of its services uses a path under the
mountpoint.

## Vault fields

Fields are written as `item/field`, in the vault that `installation.ts` names.
The third column says when a field has to be there.

| Field                                                | What it is                                                                      | Needed for              | Written by |
| ---------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------- | ---------- |
| `keel/password`                                      | Passphrase for Pulumi's state                                                   | first deploy            | you        |
| `cloudflare/password`                                | Cloudflare API token                                                            | first deploy            | you        |
| `oauth2-proxy/cookie_secret`                         | Key for the login cookie, 32 random bytes as base64 (`openssl rand -base64 32`) | first deploy            | you        |
| `vaultwarden/admin_token`                            | Argon2 hash of the admin page's password                                        | first deploy            | you        |
| `vaultwarden/smtp_email`                             | Mail relay login, which is also the sender                                      | first deploy            | you        |
| `vaultwarden/smtp_password`                          | That login's password                                                           | first deploy            | you        |
| `kanidm/idm_admin_password`                          | Kanidm's administrative account                                                 | after the deploy        | the deploy |
| `kanidm/oauth2_proxy_client_secret`                  | The login's secret with Kanidm                                                  | after the deploy        | the deploy |
| `kanidm/<name>_client_secret`                        | The same for each service with `auth: "oidc"`                                   | after the deploy        | the deploy |
| `<name>/session_key`                                 | Session key of an application added with `houseApp`                             | that service            | you        |
| `restic/password`                                    | The backup repository's password, which can't be recovered                      | backup                  | you        |
| `cifs/readwrite_username`, `cifs/readwrite_password` | NAS login that can write                                                        | backup, writable shares | you        |
| `cifs/readonly_username`, `cifs/readonly_password`   | NAS login that can only read                                                    | read-only shares        | you        |

`yarn spec <name>` prints the fields one service reads, without opening the
vault.

Secrets aren't stored in the image. Pulumi encrypts each one for the board that
uses it, and only the key on that board opens it. Pulumi's state has the
encrypted form, with one exception. Values that the deploy generates itself,
such as NetBird's keys and its owner's password, are in the state under the
passphrase's encryption.

## Commands

| Command                                 | What it does                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `yarn validate`                         | Types, lint and tests                                                                                |
| `yarn spec <name>`                      | One service with everything derived from it. Add `--profile 1g`, `4g` or `8g` for another board size |
| `yarn preview -s <host>`                | Compare with the board, and show what a deploy would change                                          |
| `yarn deploy -s <host>`                 | Compare with the board, and deploy                                                                   |
| `yarn preview:fast`, `yarn deploy:fast` | The same without the comparison                                                                      |
| `yarn bootstrap -s <host>`              | Deploy while the [NetBird server is down](operations.md#deploy-when-the-netbird-server-is-down)      |
| `yarn update`                           | Offer newer images for the services in `services.local.ts`. Add `--check` to only list them          |
| `yarn card-config <host>`               | Print a board's `keel.conf`                                                                          |
| `yarn pulumi <args>`                    | Pulumi itself, with the passphrase filled in                                                         |
| `image/card.sh <host>`                  | [Build a card](cards.md#building-a-card)                                                             |
| `scripts/pin-image.sh <image:tag>`      | Print an image's pinned form                                                                         |

The `:fast` commands miss changes made outside the repository, which are a
secret changed in the vault, a newer image behind a tag and an edit on the
board. Use the plain ones for those, and for the first deploy to a rebuilt
board.

`preview`, `deploy` and `bootstrap` pass other arguments on to Pulumi. Add
`--yes` to `deploy` to run it without a prompt.

The passphrase comes from `PULUMI_CONFIG_PASSPHRASE` if it is set, then from
`.env`, then from the vault.

## Schedules

keel doesn't set a time zone, so these times are in the one the board has.

| What runs                                                 | When                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------- |
| System update                                             | Saturday 05:00, plus up to 4 hours that stay the same for each board |
| Backup                                                    | Daily 04:00, plus up to 30 minutes                                   |
| Deleting old snapshots, and checking 5% of the repository | Sunday 04:30, plus up to 30 minutes                                  |
| Removing unused container images                          | Sunday 04:00, plus up to 30 minutes                                  |
| Checks for [alerts](operations.md#alerts)                 | Every 5 minutes                                                      |
| Retrying network shares that failed                       | Every 5 minutes                                                      |
| Updating the public address of names in `publicHosts`     | Every 15 minutes                                                     |

A weekly or daily job that was missed because the board was off runs at the next
boot.

Snapshots are kept for 7 days, 4 weeks and 6 months. If a backup and the
deletion of old snapshots meet, the later one waits for the other for up to 30
minutes.

A memory or disk problem is reported when tasks have been stalled for three
checks in a row, which is 15 minutes. The limits are 70% of the time for the
disk and 50% for memory.

## Memory

The same image runs on boards of different sizes, so memory limits come in three
profiles:

| Profile | Boards with    |
| ------- | -------------- |
| `1g`    | Less than 2 GB |
| `4g`    | 2 GB or more   |
| `8g`    | 6 GB or more   |

The board picks its profile at boot from the memory it has, and uses it for the
system's limits. Add `keel.mem_profile=4g` to the kernel command line to choose
another. The deploy picks the profile for services from `ramMb`.

When memory runs short, the board protects DNS, the proxy, Kanidm and the login,
and slows down or stops the other services. Set a service's limit in its
`memory` field. The tests expect `max` to be between 1.5 and 8 times
`measuredMb`.
