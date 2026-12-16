# Cards and recovery

Every board boots the same image. What makes a board a particular machine is a
small text file on its card, `keel.conf`. For the whole path from a blank card
to running services, follow [Getting started](getting-started.md).

## Building a card

```sh
image/card.sh <host>
```

`<host>` is one of the boards in `installation.ts`. The script builds the image,
runs its checks, turns it into a bootable disk for the Pi, writes the board's
`keel.conf` to it and boots a copy in QEMU. A card that reaches you has
therefore already reached a login prompt once.

The result is `build/card/image/keel-<host>.img`, which Etcher can flash. The
file is kept small, at about 2.3 GB, because flashing is the slow step. The
system grows to fill the card on first boot.

The computer that builds the card needs:

- podman, with permission to run `--privileged` containers
- `qemu-system-aarch64` and `qemu-img`
- git, Node and `ssh-keygen`
- an Apple Silicon Mac, because the boot check uses macOS virtualisation

`KEEL_QEMU_FIRMWARE` sets the folder with `edk2-aarch64-code.fd`, and defaults
to Homebrew's.

The card works in a Raspberry Pi 3B, 3B+ or 4. It also carries the files a Pi 5
needs and should boot one, but nobody has tried that on real hardware.

A new board boots, hardens itself, starts its DNS resolver and answers ssh.
Everything else arrives with the first deploy.

### Which image the board follows

The board takes its weekly updates from the GitHub account that your clone's
`origin` points at, as `ghcr.io/<owner>/keel:latest`. A clone of a fork
therefore follows the fork. Set `KEEL_IMAGE_REF` when you run `card.sh` to
follow another image.

## keel.conf

`keel.conf` is at the root of the card's small FAT partition, which any computer
can open:

```ini
KEEL_HOSTNAME=raspi
KEEL_ADMIN_KEY=ssh-ed25519 AAAAC3Nza... you@yours
KEEL_LAN_CIDR=192.168.1.0/24
KEEL_MESH_V4=100.92.0.0/16
KEEL_MESH_V6=fd2b:9e41:7c05::/64
```

| Key                            | What it sets                                      |
| ------------------------------ | ------------------------------------------------- |
| `KEEL_HOSTNAME`                | The board's name                                  |
| `KEEL_ADMIN_KEY`               | An ssh key that may log in, one line for each key |
| `KEEL_LAN_CIDR`                | The local network, for the firewall               |
| `KEEL_MESH_V4`, `KEEL_MESH_V6` | The mesh's address ranges, for the firewall       |

Every key is optional, and a file with only some of them applies what it has. A
value that isn't valid is skipped, as is a key keel has no use for, and the
journal says so.

The board reads the file on every boot and applies what changed. To fix a typo,
or to make the card a different board, put the card in your computer, edit the
file and boot the board again.

`yarn card-config <host>` prints the file for a board in `installation.ts`.

A card without `keel.conf` still boots, but nobody can log in to it, because the
board creates the admin account from the keys in that file.

## When a board doesn't come up

Put the card in your computer and open the FAT partition. `keel-boot.log` has
the journal, the failed units and the self-test's output from the latest boot.
`keel-boot.prev.log` has the boot before it, which is the one to read if the
board keeps restarting.

If there is no log, the failure happens before Linux starts. Attach a monitor,
or a 3.3 V serial adapter on GPIO 14 and 15.

If the board starts but you can't log in, edit `keel.conf` on the card. A
keyboard and a screen don't help, because no account in the image has a usable
password, and that includes the emergency shell. The bootloader prompt isn't
password-protected and takes kernel arguments, so it is the other way in.

After an update, wait before you decide that a board is dead. The first ssh
login has taken about six minutes on a Pi 4. A board that answered and then went
silent has probably hung, and turning the power off and on again brings it back.
Every board with an `address` in `installation.ts` also receives the other
boards' kernel messages, so `/var/log/keel/netconsole/` on another board may
hold what the silent one couldn't write to its card.

If the new version itself is the problem, see [Update the
system](operations.md#update-the-system).

## Changing the admin account

The image creates one account, named by `ADMIN_USER` in `src/config/keel.ts` and
called `keel` by default. The name doesn't decide who may log in. Both ssh and
sudo admit the `wheel` group, and the board puts the new account in that group.

An account that is already in `wheel` keeps working while the new one appears
beside it, so you can make the change over ssh without being locked out.
Building the image with another name means publishing it yourself, so work in a
fork. Follow the steps in order:

1. Run `ssh <host> id -nG` and check that the account you are using lists
   `wheel`. If it doesn't, run `sudo usermod -aG wheel <old>` on the board
   first. An account outside the group loses both ssh and sudo at the next
   reboot.
2. Change `ADMIN_USER`, then build and publish the image.
3. Run `bootc switch` on the board and reboot it, or flash a fresh card.
4. Run `ssh <new>@<host> sudo -n id`. It has to succeed, because it shows that
   the new account has both ssh and sudo without a password, which every deploy
   uses. A board where someone edited the sudo rules under `/etc` keeps those
   edits, so the new account can end up with ssh and no sudo.
5. Change `User` in the board's ssh config entry to the new name.
6. Run `sudo userdel -r <old>` on the board.

Leave the last step until the new account has worked. Until then both accounts
can log in, and deleting the old one is what makes a mistake in step 1 or 4
permanent.
