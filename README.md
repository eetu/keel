# keel

keel runs a home server on a Raspberry Pi from one repository. Half of it is an
operating system image that every board boots, and the other half is a
[Pulumi](https://www.pulumi.com/) program that deploys services on top.

The two halves change at different speeds, which is why they are separate. The
image holds the packages, the hardening and the firewall, and a change to those
costs a reboot. Boards fetch a new image once a week, and a board that comes up
badly goes back to the version it had. Services change far more often, so a
deploy applies those changes in seconds and leaves the system alone.

## What you get

One Raspberry Pi and one domain are enough for:

- **Ad blocking for the whole network.** Pi-hole answers DNS, in front of a
  resolver that runs on the board.
- **HTTPS on every service**, with a wildcard certificate and no open port 80.
- **One login for everything.** Kanidm holds the accounts, and oauth2-proxy asks
  for a login before a request reaches a service.
- **A password manager.** Vaultwarden runs behind that same login.
- **Nightly backups** to a network share, once you turn them on.

Services answer to your local network and your NetBird mesh unless you open one
to the internet.

Adding a service means writing one entry in a TypeScript file. Its container,
web address, DNS record, firewall rule and backup all come from that entry, and
deleting the entry removes the service again.

## What you need

- A Raspberry Pi 3B, 3B+ or 4
- A domain on Cloudflare
- A 1Password vault for the secrets
- A computer to deploy from, with Node, `op` and `age`
- An Apple Silicon Mac to build the first card on

## First run

```sh
git clone https://github.com/eetu/keel
cd keel
yarn install
cp src/config/installation.example.ts src/config/installation.ts
cp src/config/services.local.example.ts src/config/services.local.ts
yarn validate                  # once both files describe your setup
image/card.sh <host>           # build a card image to flash
yarn pulumi stack init <host>
yarn deploy -s <host>          # deploy everything the board runs
```

[Getting started](docs/getting-started.md) walks through each step, including
the two that happen between these commands, which are filling the vault and
giving the board a key.

## Documentation

- [Getting started](docs/getting-started.md) goes from a blank card to a running
  board.
- [Services](docs/services.md) explains how to add, change and remove one.
- [Running a board](docs/operations.md) covers deploys, updates, backups and
  alerts.
- [Cards and recovery](docs/cards.md) is for building a card, and for a board
  that doesn't come up.
- [Configuration reference](docs/configuration.md) lists every setting, secret,
  command and schedule.
- [Development](docs/development.md) describes the code, the tests and what is
  planned.

keel succeeds [raspi](https://github.com/eetu/raspi), which configures the same
kind of board with pyinfra. raspi stays the live setup for a host until that
host has been migrated.
