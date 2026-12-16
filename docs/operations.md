# Running a board

## Preview and deploy

```sh
yarn preview -s <host>    # show what would change
yarn deploy -s <host>     # change it
```

Both commands first compare the board with the recorded state, so an edit made
by hand on the board shows up as a change. Both read the vault, so run them in a
terminal where 1Password can prompt you. The [command
reference](configuration.md#commands) has faster variants that skip the
comparison.

Run deploys from one computer at a time. [Moving between
computers](#moving-between-computers) explains why.

## Rotate a secret

Change the value in 1Password and run `yarn deploy -s <host>`. The deploy
notices the new value, sends it to the board encrypted, and restarts the service
that uses it. `yarn deploy:fast` wouldn't notice, because it doesn't ask the
vault.

## Update the system

Boards update themselves. Once a week each one fetches the latest image and
restarts into it, at a time that differs from board to board so that they don't
all restart together. To update one right away:

```sh
ssh <host> sudo bootc upgrade --apply
```

If the new version comes up badly, the board goes back to the previous one by
itself. You can also do that by hand, with `sudo bootc rollback` and a reboot.

> [!IMPORTANT]
> A rollback doesn't block the bad version. The board fetches the same image
> again at the next weekly update, so publish a fixed image before then.

A card built with `card.sh` already follows the published image. To point a
board at another one, for example when you move to a fork:

```sh
ssh <host> sudo bootc switch ghcr.io/<owner>/keel:latest
```

The board fetches images without logging in, so the package has to be public.
[Publishing from a fork](development.md#publishing-from-a-fork) covers that.

A board that follows a `localhost/…` image skips its updates without reporting
an error. `sudo bootc status` on the board shows which image it follows.

## Mount a network share

Services can use folders on a NAS. Add the share to `shares` in
`installation.ts`, with a login in the vault as the
[reference](configuration.md#shares) describes, and mount a path under it in the
service's entry.

The first share on a board needs a system image that includes `mount.cifs`.
Update and reboot the board first, and deploy second. The deploy checks for the
program and stops if it's missing, because without it the share would be mounted
with no login at all.

## Backups

Every night the board saves the data of each service that has `backup: true`,
along with the git repositories in `/var/lib/git`. The snapshots go to a
[restic](https://restic.net/) repository on an SMB share, encrypted with a
password from the vault.

Backups are off until you turn them on for a board:

1. Set `backup` in `installation.ts` to the share and the folder for the
   repository.
2. Add the fields marked "backup" in the [table of vault
fields](configuration.md#vault-fields) to the vault.
3. Set `backup: true` on the board's entry under `hosts`, and deploy.

> [!CAUTION]
> Keep `restic/password` safe. Without it, every snapshot in the repository is
> unreadable, and nothing can recover it.

A backup that fails leaves a failed unit on the board, which sends an
[alert](#alerts) if you have set those up.

### Restore a service

Restores are done by hand. The first command lists the snapshots, and the second
copies one service's data out of the newest:

```sh
ssh <host> sudo python3 /etc/keel/backup.py run snapshots
ssh <host> sudo python3 /etc/keel/backup.py run restore latest --include /var/lib/vaultwarden --target /var/tmp/keel-restore
```

The files land in `/var/tmp/keel-restore`, and the live data isn't touched. Stop
the service, move what you need into place and start the service again.
Everything after `run` goes to restic, so its other commands work the same way.

### Snapshots that outlive a change

Old snapshots are deleted on a schedule, separately for each set of backed-up
folders. When you add or remove a service, the set changes and a new series
starts. The old series then stays in the repository until you delete it by hand.

Don't work around that with `--group-by host`. It would treat every snapshot the
board ever made as one series, and the first run would delete most of the
history.

## Alerts

With `alerts` set in `installation.ts`, the board checks itself every five
minutes and posts to an [ntfy](https://ntfy.sh/) topic when a service fails,
when it keeps restarting, or when the board has been short of memory or disk
throughput for a while. Each problem is posted once, with the end of the
service's log, and again when it clears.

- Use a long, random topic, because anyone who knows it can read the alerts and
  post to them.
- Use an ntfy server that doesn't run on the board, because a board that is down
  can't report that.

Nothing outside the board checks on it yet, so a board that loses power or
network sends no alert at all.

## Deploy when the NetBird server is down

If a board runs the NetBird coordinator and the coordinator isn't answering, for
example on a rebuilt board, `yarn deploy` fails before it can start it. Use
these instead:

```sh
yarn bootstrap -s <host>    # deploy everything except the mesh's settings
yarn deploy -s <host>       # then deploy those too
```

> [!WARNING]
> Don't set `KEEL_SKIP_MESH` yourself to get the same effect. `yarn bootstrap`
> also tells Pulumi to leave the mesh's settings alone, and without that part
> the deploy would delete the groups, keys and routes of a working mesh.

## Moving between computers

Pulumi keeps its record of every board in the `state/` folder, which is
gitignored. The secrets in it are encrypted with the passphrase. The folder is
meant to be synced between your computers with
[Syncthing](https://syncthing.net/), and `state/.stignore` leaves the large
history folders out.

The two gitignored files in `src/config/` have to move too, for example with
your dotfiles.

- **Share `state/` and nothing above it.** Sharing the whole clone would copy
  everything in it to every synced device.
- **Deploy from one computer at a time**, and let the folder finish syncing
  before you switch. Pulumi's lock file can't stop a second computer that hasn't
  received it yet.
- **Look for conflicts.** A `*.sync-conflict-*` file in `state/` means that two
  computers wrote at once. Keep the newer file, and compare the other one with
  it before you delete anything.
- **Don't keep `state/` on an SMB share.** macOS adds a `._*` file next to every
  file it writes there, and Pulumi fails on those with `invalid character
  '\x00'`.
