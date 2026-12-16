# Services

A service is one entry in a catalog. The five that come with keel are in
`src/config/services.ts`, and the ones you add go in
`src/config/services.local.ts`, which is gitignored. The deploy treats both
lists alike.

A board runs the whole catalog unless its entry in `installation.ts` names a
subset in `services`.

## Add a service

For somebody else's software, write the entry out. The example file has one to
start from:

```ts
{
  name: "memos",
  description: "Notes",
  image: "ghcr.io/usememos/memos@sha256:71a5b4738d1b...",
  port: 5230,
  memory: { max: 96, tier: "apps" },
  subdomain: "notes",
  auth: "edge",
  mounts: ["/var/lib/memos:/var/opt/memos:Z"],
  backup: true,
}
```

Then check it and deploy it:

```sh
yarn validate
yarn spec memos              # everything the entry turns into, as JSON
yarn deploy -s <host>
```

The entry above gives the service an address at `notes.<your domain>`, a login,
a memory limit and a place in the nightly backup. `ServiceSpec` in
`src/config/spec.ts` documents every field.

Pin an image by digest. `scripts/pin-image.sh <image:tag>` prints the pinned
form, and you should never type a digest by hand, because a made-up one passes
every check until the deploy.

Set `memory.max` from what the service uses. Once it runs, measure it on the
board with `systemd-cgtop -1 -n1 --order=memory`, and record the result as
`measuredMb`.

A service can also depend on another one, with `dependsOn`. That only sets the
order in which they start, so the other service has to be on the board already.
A name that isn't there stops the deploy before it changes anything.

## Choose how people log in

| `auth` | What protects the service                                                              |
| ------ | -------------------------------------------------------------------------------------- |
| `edge` | oauth2-proxy asks for a Kanidm login before any request gets through                   |
| `oidc` | The service does its own login against Kanidm                                          |
| `open` | The network allowlist alone, which says where a request comes from but not who sent it |

Use `edge` unless the service needs to handle the login itself. All three sit
behind an allowlist that admits the local network and the mesh. A subdomain
listed in `publicHosts` in `installation.ts` is exempt from that allowlist, and
anybody on the internet can reach it once port 443 is forwarded to the board.

With `oidc`, the deploy registers the service with Kanidm and writes the
client's secret to `kanidm/<name>_client_secret` in the vault. If you registered
the client by hand earlier, the deploy adopts it and adds what is missing. The
next `yarn preview` then shows what it would remove, so that you can read it
first.

## Add an application you built

Small applications tend to look alike, with one port, one SQLite file, one
address and one login. `houseApp` fills in everything those have in common:

```ts
import { houseApp } from "./templates/houseApp";

// in LOCAL_SERVICES
houseApp({
  name: "atlas",
  description: "The next thing you build",
  image: "ghcr.io/you/atlas:main",
  port: 3010,
  memory: { max: 96, measuredMb: 30 },
  auth: "edge",
  env: { ATLAS_LISTEN: "0.0.0.0:3010", ATLAS_DB: "/data/atlas.db" },
}),
```

From that, the application gets:

- `atlas.<your domain>` in public DNS, behind the allowlist and the login
- `/var/lib/atlas` on the board, mounted at `/data` and backed up every night.
  The image is expected to run as uid 1000.
- `SESSION_KEY`, for signing its session cookie. Add the value to the vault as
  `atlas/session_key` before you deploy.
- a private network with no route to the internet
- its image tag resolved to a digest on every deploy, so a new build of `main`
  arrives with the next `yarn deploy`

### Tell the application where to listen

`env` is passed on exactly as written, because the names in it belong to your
application. Two of the values matter to the deployment:

- **The listen address.** Use `0.0.0.0:<port>` with `edge` or `open`, because
  the application then runs in a separate network. Use `127.0.0.1:<port>` with
  `oidc`, because there `0.0.0.0` would put the application directly on the
  local network. If the address is wrong, the first request gets no answer.
- **The database path.** Keep it under `/data`. A file anywhere else is missing
  from the backup, and nothing warns you.

### Override what it fills in

Any other `ServiceSpec` field, such as `subdomain`, `egress` or `backup`,
replaces the derived value. `env`, `secretEnv`, `mounts` and `setup` are merged
with the derived ones, and setting the same variable or mount twice is an error.

If you need more than two overrides, write the entry out instead.
`tests/houseApp.test.ts` has one application in both forms, which you can copy.
Don't paste the output of `yarn spec`, because it holds the finished values
rather than the entry they came from.

### Let the application do its own login

An application that runs an OIDC login itself sets two fields:

```ts
auth: "oidc",
identityItem: "kanidm",
```

The application then gets `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`
and `OIDC_REDIRECT_URL` in its environment.

> [!WARNING]
> An `oidc` application runs on the board's own network, and no other setting is
> accepted for it. From there it can reach the internet, and it can also connect
> directly to every other service on the board, including Kanidm, Vaultwarden
> and the login itself. Those connections skip both the allowlist and the login.
> Use `oidc` only for an application you trust with all of that. With `edge`,
> the application can reach none of it.

The board's network is needed because the application has to call Kanidm during
a login, and Kanidm's address answers only the local network and the mesh.

## Route to a service on another machine

An entry in `LOCAL_REMOTES`, in the same file, gives a service elsewhere on the
network an address and a login on this board:

```ts
export const LOCAL_REMOTES: readonly RemoteSpec[] = [
  {
    name: "printer",
    description: "The 3D printer's web page",
    subdomain: "printer",
    upstream: "http://192.168.1.40:80",
    auth: "edge",
  },
];
```

## Remove a service

Delete its entry and deploy. The service stops, and its route, DNS record,
firewall rule and Kanidm client go with it, as does the board's copy of its
secrets. The data stays in `/var/lib/<name>` on the board until you delete it,
and the vault keeps its fields.

Removing a service changes what is backed up, which has a consequence for old
snapshots. [Snapshots that outlive a
change](operations.md#snapshots-that-outlive-a-change) explains it.
