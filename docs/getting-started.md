# Getting started

Follow these steps to take a blank card to a board running the five services
that come with keel: Traefik, Kanidm, oauth2-proxy, Pi-hole and Vaultwarden.

## Before you start

You need:

- **A Raspberry Pi 3B, 3B+ or 4** and a card for it. If the board already runs
  something, use a second card, so that you can swap the old one back.
- **A domain on Cloudflare**, and an API token that can edit its DNS records.
  The deploy uses the token to prove that you own the domain when it requests
  the certificate, and to create the public DNS records.
- **A 1Password vault**, with the `op` command line tool unlocked by the desktop
  app.
- **A computer to deploy from**, with the Node version in `.node-version` and
  `age`. Pulumi is installed with the other dependencies.
- **A way to build the card**, which takes podman, QEMU and, for now, an Apple
  Silicon Mac. [Cards and recovery](cards.md#building-a-card) has the details.

[Development](development.md#replacing-a-product) says what it takes to use
another DNS provider or secret store.

## 1. Install and describe your setup

```sh
git clone https://github.com/eetu/keel
cd keel
yarn install
```

`yarn` is included in the repository. A `yarn` already on your machine hands
over to that copy, and without one you can run the file in `.yarn/releases` with
`node`, for example `node .yarn/releases/yarn-<version>.cjs install`.

Two files describe your setup. Both are gitignored, and both have to exist, even
if you have no services to add.

```sh
cp src/config/installation.example.ts src/config/installation.ts
cp src/config/services.local.example.ts src/config/services.local.ts
```

- **`installation.ts`** holds the network, the vault's name and the boards. Fill
  in every field, because the types ask for all of them. If you don't plan to
  use backups yet, leave the example's values in `backup`. Change the `alerts`
  topic to something long and random, or remove `alerts`, because anyone who
  knows the topic can read the alerts.
- **`services.local.ts`** holds the services you add to the five. The example
  has one real entry, `memos`, and the first deploy would start it. Replace it
  with your own, or empty the list.

Each board's name under `hosts` is also the name of its Pulumi stack and its ssh
alias. Put the public ssh keys that may log in under `adminKeys`. Leave
`ageRecipient` out until step 4.

```sh
yarn validate
```

`yarn validate` checks the types and runs the tests against your two files.

## 2. Fill the vault

Nothing creates the vault items for you. Add the fields marked "first deploy" in
the [table of vault fields](configuration.md#vault-fields) to the vault that
`installation.ts` names.

One of them is `keel/password`, the passphrase that encrypts Pulumi's state. A
computer without access to the vault can have it in `.env` instead, as
`.env.example` shows.

## 3. Make a card

```sh
image/card.sh <host>
```

`card.sh` builds the image, adds the board's name, keys and network to it, and
boots the result once in an emulator. Flash the file it prints,
`build/card/image/keel-<host>.img`, with [Etcher](https://etcher.balena.io/),
and start the board with the card.

In your router, reserve the address you set as `lanAddress` for the board. Then
give the board an entry in `~/.ssh/config`:

```ssh-config
Host raspi
    HostName 192.168.1.2
    User keel
```

`keel` is the account that the image creates. If you'd rather log in under
another name, [change it](cards.md#changing-the-admin-account) before you build
the first card.

If the board doesn't answer, see [when a board doesn't come
up](cards.md#when-a-board-doesnt-come-up).

## 4. Give the board a key

Secrets are encrypted for one board at a time. The first command creates the key
on the board, where the private half stays, and the second prints the public
half:

```sh
ssh <host> "age-keygen | sudo install -D -m 600 /dev/stdin /etc/keel/age.key"
ssh <host> sudo age-keygen -y /etc/keel/age.key
```

Set the printed value as `ageRecipient` on the board's entry in
`installation.ts`.

## 5. Deploy

```sh
yarn pulumi stack init <host>
yarn deploy -s <host>
```

Run the deploy in a terminal where 1Password can prompt you. The deploy starts
the services in the order they depend on each other, from the DNS resolver to
the login in front of everything, so there is nothing to stage by hand. Kanidm
generates some secrets itself, and the deploy writes those to the vault.

Requesting the certificate takes a few minutes, and the deploy waits for it.

### If the deploy stops

Pulumi stops at the first error, and some services may be running by then. A
missing secret is reported by name, as `item/field`. Fix the cause and run `yarn
deploy -s <host>` again, and it continues from where it stopped.

## After the first deploy

- **Create an account.** keel registers services with Kanidm but doesn't create
  people. Sign in to Kanidm as `idm_admin`, with the password the deploy wrote
  to `kanidm/idm_admin_password`, and add a person there. [Kanidm's
documentation](https://kanidm.github.io/kanidm/stable/) has the commands.
  Until then, nobody can pass the login.
- **Use Pi-hole on the network.** Set the board's address as the DNS server in
  the router's DHCP settings.
- **Turn on backups** once you have a network share for them, as described in
  [Backups](operations.md#backups).
- **Add your own services** with the [services guide](services.md).
