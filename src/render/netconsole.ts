import { dedent, file, merge, script, type Tree } from "./tree";

/**
 * Every board's kernel console, sent to the other boards as it is printed.
 *
 * A board that hangs keeps nothing: the first boot after an update has stopped
 * answering — not even ARP — with a persistent journal that reached the disk for
 * its first 25 seconds and then for none of the next five minutes. Whatever the
 * kernel said in between existed only in the memory of a machine somebody then
 * power-cycled. netconsole is the kernel's own console over UDP, written from
 * the printk path with no userspace, no filesystem and no ARP of its own, so the
 * last lines before a hang land on a board that is still up.
 *
 * Which boards those are is the deploy's to say, because one image boots every
 * board: `/etc/keel/netconsole.conf` lists the peers' addresses, one per line,
 * and the same addresses fill `fleet4`, the set the receiving port admits.
 */
export const NETCONSOLE_PORT = 6666;
export const NETCONSOLE_CONFIG_PATH = "/etc/keel/netconsole.conf";
export const NETCONSOLE_LOG_DIR = "/var/log/keel/netconsole";
export const KEEL_NETCONSOLE_SERVICE = "keel-netconsole.service";
export const KEEL_NETCONSOLE_SINK_SOCKET = "keel-netconsole-sink.socket";

// In /usr/libexec rather than /usr/lib/keel: that tree is bin_t, so systemd runs
// both scripts as unconfined_service_t, which may load a module, write configfs
// and set the console level — none of which init_t is allowed.
const SENDER_SCRIPT = "/usr/libexec/keel/netconsole";
const SINK_SCRIPT = "/usr/libexec/keel/netconsole-sink";

/**
 * The deploy layer's file: one peer per line, sorted. Written even when it names
 * nobody, for the reason `50-services.nft` is — and the script skips a `#` line
 * as it skips a blank one, so a comment is a body with nothing to send to.
 */
export function renderNetconsoleConfig(peers: readonly string[]): string {
  const sorted = [...new Set(peers)].sort();
  if (sorted.length === 0) {
    return "# No other board with an address: this one's console goes nowhere.\n";
  }
  return sorted.map((peer) => `${peer}\n`).join("");
}

/**
 * Rebuilt from the file on every run, so a reload after a deploy drops a peer the
 * file stopped naming as well as adding one it started to.
 *
 * netconsole writes Ethernet frames itself, so the next hop's MAC is looked up
 * here. One not yet known — a peer rebooting in the same update window, which is
 * exactly when this matters — gets the broadcast address instead: the peer still
 * takes the packet, because the IP is its own, and every other host drops it.
 *
 * The console level is what decides how much of this is worth having. A console
 * prints what is below its level, and the board's is 3: emergencies, alerts and
 * critical messages, which leaves out the I/O errors and USB resets a storage
 * stall would announce itself with. 7 sends everything short of debug — about
 * ten lines a minute on a settled board, most of them SELinux notices. Raised and
 * never lowered: a board whose peers all left prints a little more to its own
 * screen until it next boots.
 *
 * Always exits 0. A peer that cannot be reached is logged and skipped, and the
 * unit stays active, so the deploy's reload after its next change has a running
 * unit to reload.
 */
function sender(): Tree {
  return merge(
    script(
      SENDER_SCRIPT,
      dedent(`
        #!/bin/sh
        set -u
        conf=${NETCONSOLE_CONFIG_PATH}
        targets=/sys/kernel/config/netconsole

        [ -f "$conf" ] || exit 0
        if ! modprobe netconsole; then
            echo "netconsole module did not load"
            exit 0
        fi
        mountpoint -q /sys/kernel/config || mount -t configfs none /sys/kernel/config

        for target in "$targets"/keel-*; do
            [ -d "$target" ] || continue
            echo 0 > "$target/enabled"
            rmdir "$target"
        done

        n=0
        while read -r peer; do
            case "$peer" in ""|"#"*) continue ;; esac
            if ! route=$(ip -4 route get "$peer" 2>&1); then
                echo "no route to $peer: $route"
                continue
            fi
            set -- $(printf '%s' "$route" | awk '{
                for (i = 1; i < NF; i++) {
                    if ($i == "dev") dev = $(i + 1)
                    if ($i == "src") src = $(i + 1)
                    if ($i == "via") via = $(i + 1)
                }
            } END { print dev, src, via }')
            dev=\${1:-} src=\${2:-} hop=\${3:-$peer}
            if [ -z "$dev" ] || [ -z "$src" ]; then
                echo "cannot read a route to $peer from: $route"
                continue
            fi
            ping -c 1 -W 2 "$hop" > /dev/null 2>&1
            mac=$(ip neigh show "$hop" dev "$dev" | awk '{
                for (i = 1; i < NF; i++) if ($i == "lladdr") print $(i + 1)
            }')
            target="$targets/keel-$n"
            mkdir "$target"
            echo "$dev" > "$target/dev_name"
            echo "$src" > "$target/local_ip"
            echo "$peer" > "$target/remote_ip"
            echo "\${mac:-ff:ff:ff:ff:ff:ff}" > "$target/remote_mac"
            echo ${NETCONSOLE_PORT} > "$target/remote_port"
            if echo 1 > "$target/enabled"; then
                echo "console to $peer via $dev (\${mac:-broadcast})"
                n=$((n + 1))
            fi
        done < "$conf"

        [ "$n" -eq 0 ] || dmesg -n 7
        exit 0
      `),
    ),
    file(
      `/usr/lib/systemd/system/${KEEL_NETCONSOLE_SERVICE}`,
      dedent(`
        [Unit]
        Description=Send the kernel console to the other boards
        After=network-online.target
        Wants=network-online.target

        [Service]
        Type=oneshot
        RemainAfterExit=yes
        ExecStart=${SENDER_SCRIPT}
        ExecReload=${SENDER_SCRIPT}

        [Install]
        WantedBy=multi-user.target
      `),
    ),
  );
}

/**
 * The receiving end, on every board, behind the packet filter's `fleet4`.
 *
 * Socket-activated, so a quiet fleet keeps no interpreter resident on a board
 * that has no memory to spare: systemd holds the port, starts the script at the
 * first datagram, and the script exits once ten minutes pass with nothing — a
 * boot's burst stays one process, and the socket queues whatever arrives while
 * it is gone.
 *
 * One file per sending board, each line stamped with the time it arrived here:
 * netconsole's own stamps count from the sender's boot, and the sender's clock is
 * the thing a board that hangs early never got to set. Cut at a megabyte into one
 * `.1`, so the files have a ceiling on an SD card and still hold several boots.
 */
function sink(): Tree {
  return merge(
    script(
      SINK_SCRIPT,
      dedent(`
        #!/usr/bin/python3 -I
        import os
        import socket
        import time

        LOG_DIR = "${NETCONSOLE_LOG_DIR}"
        CAP = 1024 * 1024
        IDLE = 600

        sink = socket.socket(fileno=3)
        sink.settimeout(IDLE)
        while True:
            try:
                data, sender = sink.recvfrom(65535)
            except TimeoutError:
                break
            address = sender[0].removeprefix("::ffff:")
            # A file name built from the network: digits and dots, or nothing.
            if not address.replace(".", "").isdigit():
                continue
            path = os.path.join(LOG_DIR, address + ".log")
            try:
                if os.path.getsize(path) > CAP:
                    os.replace(path, path + ".1")
            except FileNotFoundError:
                pass
            stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            with open(path, "a", encoding="utf-8") as out:
                for line in data.decode("utf-8", "replace").splitlines():
                    print(stamp, line, file=out)
      `),
    ),
    file(
      `/usr/lib/systemd/system/${KEEL_NETCONSOLE_SINK_SOCKET}`,
      dedent(`
        [Unit]
        Description=Receive the other boards' kernel consoles

        [Socket]
        ListenDatagram=${NETCONSOLE_PORT}

        [Install]
        WantedBy=sockets.target
      `),
    ),
    file(
      "/usr/lib/systemd/system/keel-netconsole-sink.service",
      dedent(`
        [Unit]
        Description=Write the other boards' kernel consoles under ${NETCONSOLE_LOG_DIR}

        [Service]
        ExecStart=${SINK_SCRIPT}
        LogsDirectory=${NETCONSOLE_LOG_DIR.slice("/var/log/".length)}
      `),
    ),
  );
}

export function renderNetconsole(): Tree {
  return merge(sender(), sink());
}
