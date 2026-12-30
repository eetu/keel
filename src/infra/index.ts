/**
 * The Pulumi program. One stack per host; the stack name is the host's
 * ssh_config alias, which is also how the providers reach it.
 *
 * Pulumi owns what changes often and has something to read back: the services,
 * their routes, their caps, the ports the packet filter admits to them, the
 * public DNS records, the mesh's own account state, and (as they land) Kanidm
 * clients and each host's booted image digest. The image owns the machine.
 *
 * **Nothing here shells out.** Pulumi previews by evaluating this file, so a
 * registry lookup or a vault read at module scope would fire on every
 * `pulumi preview`. Both live inside resources instead — `ImageDigest` and
 * `SealedEnv` — which is why picking up a moved tag or a rotated credential is
 * `pulumi up --refresh` and neither costs a bare preview anything. The zone
 * lookup below is the exception and is one on purpose: it is the official
 * Cloudflare provider's own invoke, so it runs whenever this file is evaluated,
 * out of a token `scripts/pulumi.ts` puts in the environment beforehand.
 */

import { createHash } from "node:crypto";
import process from "node:process";

import * as cloudflare from "@pulumi/cloudflare";
import * as pulumi from "@pulumi/pulumi";

import { BACKUP_SECRET_ENV, BACKUP_VAULT_ITEM, RESTIC_IMAGE } from "../config/backup";
import { CLOUDFLARE_FIELD, CLOUDFLARE_ITEM } from "../config/cloudflare";
import { INSTALLATION } from "../config/installation";
import { REMOTES, SERVICES } from "../config/services";
import {
  catalogOf,
  consolePeers,
  DAY_SECONDS,
  dependencyNames,
  deployedAccountEmail,
  deploymentGaps,
  fleetCatalog,
  fleetServices,
  isRouted,
  oidcRegistrations,
  orderServices,
  placedRemotes,
  publicRecords,
  remotesRoutedBy,
  resolveSecretRefs,
  roleHost,
  roles,
  routedServices,
  runSetup,
  secretFields,
  secretsPath,
  serviceOrigin,
  unbackedServices,
  wanRecords,
} from "../config/spec";
import { ALERT_CONFIG_PATH, renderAlertConfig } from "../render/alert";
import { BACKUP_SECRETS_PATH, backupSet, renderBackupConfig } from "../render/backup";
import { DDNS_CONFIG_PATH, DDNS_SECRETS_PATH, renderDdnsConfig } from "../render/ddns";
import { HOSTS_CONFIG_PATH, KEEL_HOSTS_SERVICE, renderHostsConfig } from "../render/hosts";
import { MESH_INTERFACE } from "../render/mesh";
import { isIpAddress, mountedShares } from "../render/mount";
import {
  KEEL_NETCONSOLE_SERVICE,
  NETCONSOLE_CONFIG_PATH,
  renderNetconsoleConfig,
} from "../render/netconsole";
import { NFT_FORWARD_PATH, renderNftForward } from "../render/nftForward";
import { NFT_GUARD_PATH, renderNftGuard } from "../render/nftGuard";
import {
  NFT_SERVICES_PATH,
  nftSetElements,
  publicProxyIngress,
  renderNftServices,
} from "../render/nftPorts";
import { NETWORK_NAMES, networkQuadlet } from "../render/quadlet";
import CertSync from "./certSync";
import KeelBackup from "./keelBackup";
import CifsMount from "./mount";
import declareMesh from "./netbird";
import { ImageDigest } from "./providers/imageDigest";
import { KanidmAdmin, KanidmClient, KanidmSignIn } from "./providers/kanidmClient";
import { BootstrapAccount, BootstrapConnector } from "./providers/netbirdAccount";
import { PacketFilter } from "./providers/packetFilter";
import { RemoteFile } from "./providers/remoteFile";
import { SealedEnv } from "./providers/sealedEnv";
import { SecretFile } from "./providers/secretFile";
import { SystemdUnit } from "./providers/systemdUnit";
import Service, { SERVICE_TYPE } from "./service";
import { zoneRecordKey, zoneRecordName } from "./zoneRecords";

const config = new pulumi.Config();

const hostName = pulumi.getStack();
const host = INSTALLATION.hosts[hostName];
if (!host) {
  throw new Error(
    `stack '${hostName}' is not a known host — see INSTALLATION.hosts in src/config/installation.ts`,
  );
}

/**
 * Where to actually connect. Defaults to the stack name, which is the ssh_config
 * alias of the real machine — so a stack called `raspi` reaches raspi unless told
 * otherwise, and a test has to say so explicitly rather than by omission.
 */
const sshTarget = config.get("sshTarget") ?? hostName;

/** An alternate ssh_config, for reaching a guest that is not in the real one. */
const sshConfigPath = config.get("sshConfig");
const sshArgs = sshConfigPath === undefined ? undefined : ["-F", sshConfigPath];

if (sshTarget !== hostName) {
  pulumi.log.warn(`deploying ${hostName}'s configuration to '${sshTarget}', not to ${hostName}`);
}

/**
 * Whose age identity secrets are sealed to. Normally the host's, recorded in
 * `installation.ts` when the identity is generated on it; overridable per stack so a
 * throwaway target (a QEMU guest, a rebuilt host) can carry its own without it
 * being written into shared config.
 */
const ageRecipient = config.get("ageRecipient") ?? host.ageRecipient;

/**
 * The vault every secret field is read out of. It comes from the installation
 * object rather than from the environment, because which vault holds this
 * fleet's items is a fact about the fleet — and a default here would be one
 * house's vault name that every other deploy read without being told.
 */
const vault = INSTALLATION.vault;

/**
 * Break glass: declare everything except the state that lives behind the mesh's
 * own API.
 *
 * `src/infra/netbird.ts` resolves the coordinator's built-in `All` group with a
 * provider *invoke*, which fires while this program is being evaluated — the
 * same shape as the Cloudflare zone lookup, and the same cost. When the
 * coordinator answers that is invisible. When it does not, the invoke's
 * rejection fails the preview, and a failed preview means **no resource is
 * applied at all** — including the ones that would start the coordinator. A
 * board whose mesh is down cannot be deployed, and the deploy is the only way
 * to bring the mesh up. That is a bootstrap with no fixed point, and rebuilding
 * this board on new hardware walked straight into it.
 *
 * So the loop can be cut, from `yarn bootstrap -s <host>`, which sets this and
 * passes the mesh's own resources to `--exclude` so that skipping to declare
 * them is not read as a decision to delete them. It is deliberately not a
 * Pulumi config value: config persists in the stack file, and a board left
 * half-declared because somebody set a flag six months ago and forgot is worse
 * than the failure this avoids. An environment variable lasts one command.
 *
 * It is not a staged subset in the sense `CLAUDE.md` refuses — nothing about
 * which *services* deploy changes, and the ordering between them is still the
 * graph's. What it defers is one service's API state, which is the one thing in
 * this program that cannot be planned while that service is down.
 */
const SKIP_MESH = process.env.KEEL_SKIP_MESH === "1";
if (SKIP_MESH) {
  pulumi.log.warn(
    "KEEL_SKIP_MESH=1 — the mesh's API state is not declared this run. Without --exclude " +
      "covering its resources, this deploy deletes them. Use `yarn bootstrap` unless you " +
      "know otherwise, and re-run `yarn deploy` once the coordinator answers.",
  );
}

/**
 * What this host runs: the whole catalog, or exactly the entries its `services`
 * list names.
 *
 * That list is the whole selector, and it is checked before anything is planned:
 * a name no entry is called is a typo, and a typo that filtered to nothing would
 * be a service that silently never arrives — the one failure a selector must not
 * have. There is no per-stack subset beyond it to bring services up in stages,
 * because the ordering a staged deploy would stand in for is in the graph — the
 * resolver before the proxy, the proxy before the certificate its reader waits
 * for, the issuer before the gate that asks it.
 */
const listed = host.services;
const unknown = (listed ?? []).filter((name) => !SERVICES.some((spec) => spec.name === name));
if (unknown.length > 0) {
  throw new Error(
    `${hostName} lists ${unknown.map((name) => `'${name}'`).join(", ")}, which no catalog entry ` +
      `is called — known: ${SERVICES.map((spec) => spec.name).join(", ")}`,
  );
}
const mine = routedServices(INSTALLATION, SERVICES, hostName);

/**
 * Which deployed entry is the proxy, the identity provider and the gate. Resolved
 * over what this host actually deploys rather than over the whole catalog, so a
 * capability an entry needs is one that will be running beside it — and two
 * entries claiming one role stops here, because there is no answer to which of
 * them a route or a client should be pointed at.
 *
 * Remotes are not selected by the host's `services` list, since nothing about
 * one runs on any board. They go to whichever host runs the proxy.
 */
const remotes = [...REMOTES, ...placedRemotes(INSTALLATION, SERVICES)];
const catalog = catalogOf(mine, remotesRoutedBy(mine, remotes));

/** Every vhost on the LAN, for a setup that writes names rather than routes. */
const fleet = fleetCatalog(INSTALLATION, SERVICES, remotes) ?? catalog;

/**
 * Roles wherever in the fleet they run, for a setup that reaches one on another
 * board and for the resource that makes an account on the hub there.
 */
const everywhere = roles(fleetServices(INSTALLATION, SERVICES));
const hubHost = roleHost(INSTALLATION, SERVICES, "metrics");
const hub =
  everywhere.metrics === undefined || hubHost === undefined
    ? undefined
    : { host: hubHost === hostName ? sshTarget : hubHost, claimed: everywhere.metrics };

/**
 * Everything the deployed set names and would not find, raised while the plan is
 * still on someone's screen. A route referencing a middleware the proxy has no
 * definition for is a router it refuses to build: the vhost fails closed, with
 * the reason in a log nobody is reading. That is the failure this exists for.
 */
const gaps = deploymentGaps(catalog, fleet, everywhere);
for (const warning of gaps.warnings) pulumi.log.warn(warning);
if (gaps.errors.length > 0) {
  throw new Error(`${sshTarget}: ${gaps.errors.join("; ")}`);
}

/**
 * The deployed set in an order that starts each service after what it needs
 * running, and the refusal of a set that has no such order. The whole catalog is
 * passed as well, so a dependency this host's `services` list leaves out is
 * reported as the selection question it is rather than as a name nobody has heard
 * of.
 */
const ordered = orderServices(catalog, SERVICES);

/**
 * `SealedEnv`'s two halves, from a resolved variable -> item/field map: the field
 * each variable reads, and — only for the variables whose field is on some other
 * item — which item that is. `fieldItems` is left off entirely when there are
 * none, because an absent key and an empty map have to look the same to a diff.
 */
function sealedFields(
  item: string,
  sources: Record<string, { item: string; field: string }>,
): { fields: Record<string, string>; fieldItems?: Record<string, string> } {
  const fields = Object.fromEntries(
    Object.entries(sources).map(([name, source]) => [name, source.field]),
  );
  const foreign = Object.fromEntries(
    Object.entries(sources)
      .filter(([, source]) => source.item !== item)
      .map(([name, source]) => [name, source.item]),
  );
  return { fields, ...(Object.keys(foreign).length > 0 ? { fieldItems: foreign } : {}) };
}

/**
 * The NAS shares this host holds, one component each — created because something
 * being deployed binds a path under one, so a network's other shares cost this
 * board no credentialed access to them. The service's ordering against the mount
 * is quadlet's, derived from the `Volume=` source, so the one thing checked here
 * is that the source is spelled the way that derivation can see it.
 */
const shares = mountedShares(mine, INSTALLATION.shares);
if (shares.length > 0 && ageRecipient === undefined) {
  throw new Error(
    `${sshTarget} mounts ${shares.map((mount) => mount.share.mountpoint).join(", ")} but has ` +
      "no ageRecipient — generate an identity on the host and record its public half",
  );
}

/**
 * Every name a share or the backup target is given rather than addressed —
 * `keel-hosts.service`'s own input, written whether or not it names anything
 * for the reason `nft-services` below is: an absent file and a present but
 * empty one converge differently, and only the second is safe for a run with
 * nothing to resolve to overwrite blindly.
 */
const hostNames = [
  ...shares.map((mount) => mount.share.host),
  ...(host.backup === true ? [INSTALLATION.backup.host] : []),
].filter((name) => !isIpAddress(name));
const hostsConfig = renderHostsConfig(hostNames);
const hostsFile = new RemoteFile("keel-hosts-config", {
  host: sshTarget,
  sshArgs,
  path: HOSTS_CONFIG_PATH,
  content: hostsConfig,
  mode: "644",
});
// `reload`, for the same reason `nftables` below is: the unit is the image's, it
// ran at boot and stays active, so a `start` on it does nothing — and a name
// written after boot has to be resolved before the mount unit written beside it
// asks for it, not at the timer's next tick. Its ExecReload= is the resolver
// itself, and a destroy leaves the unit and the timer alone.
const hostsUnit = new SystemdUnit(
  "keel-hosts",
  {
    host: sshTarget,
    sshArgs,
    unit: KEEL_HOSTS_SERVICE,
    quadlet: false,
    action: "reload",
    trigger: createHash("sha256").update(hostsConfig).digest("hex"),
  },
  { dependsOn: [hostsFile] },
);

/**
 * Where the image's failure poller posts: the sink the catalog declares, or a
 * file saying there is none. Written unconditionally for the reason the names
 * file above is, and read by `keel-alert.service` at its next tick — nothing to
 * restart, because the poller reads it fresh every time it runs.
 */
new RemoteFile("keel-alert-config", {
  host: sshTarget,
  sshArgs,
  path: ALERT_CONFIG_PATH,
  content: renderAlertConfig(INSTALLATION.alerts),
  mode: "644",
});

/**
 * Where this board's kernel console goes, and — through `fleet4` in the port
 * file below — whose it admits: one list, so a board never sends to a peer that
 * drops it. Reloaded rather than started for the reason `keel-hosts` is: the
 * unit ran at boot and stays active, and its ExecReload= rebuilds the targets.
 */
const peers = consolePeers(INSTALLATION, hostName);
const netconsoleConfig = renderNetconsoleConfig(peers);
const netconsoleFile = new RemoteFile("keel-netconsole-config", {
  host: sshTarget,
  sshArgs,
  path: NETCONSOLE_CONFIG_PATH,
  content: netconsoleConfig,
  mode: "644",
});
new SystemdUnit(
  "keel-netconsole",
  {
    host: sshTarget,
    sshArgs,
    unit: KEEL_NETCONSOLE_SERVICE,
    quadlet: false,
    action: "reload",
    trigger: createHash("sha256").update(netconsoleConfig).digest("hex"),
  },
  { dependsOn: [netconsoleFile] },
);

/**
 * A share's mount depends on this host's name reaching `/etc/hosts` first:
 * `mount.cifs` resolves through `getaddrinfo`, which reads that file before it
 * asks anything else, so a name absent from it is a mount that fails on its
 * first attempt.
 */
const mounts = new Map(
  shares.map((mount) => [
    mount.unit,
    new CifsMount(
      { host: sshTarget, mount, vault, ageRecipient: ageRecipient!, sshArgs },
      { dependsOn: [hostsUnit] },
    ),
  ]),
);

/**
 * The image ships the same two files under `/usr/share/containers/systemd`;
 * these shadow them (quadlet reads `/etc` first), so a network fix reaches a
 * running host as a `pulumi up` rather than an image rebuild and a reboot.
 * Written only where something will join one.
 */
const networks = mine.some((spec) => (spec.egress ?? "internal") !== "host")
  ? (["internal", "open"] as const).map(
      (kind) =>
        new RemoteFile(`network-${NETWORK_NAMES[kind]}`, {
          host: sshTarget,
          sshArgs,
          path: `/etc/containers/systemd/${NETWORK_NAMES[kind]}.network`,
          content: networkQuadlet(NETWORK_NAMES[kind], kind),
          mode: "644",
        }),
    )
  : [];

/**
 * What this board forwards for, as a packet-filter drop-in.
 *
 * Two rules and two questions, both answered from the deployed set. The open
 * bridge's accept is carried only where something is actually on that bridge;
 * the image carries the same rule, so this is what closes the gap on a board
 * booted from one that predates it — a `pulumi up` rather than a rebuild and a
 * reboot of the host that answers LAN DNS. The mesh interface's accept is
 * carried only where this board enrols as the overlay's routing peer, and it is
 * in no image at all: the forward chain is policy drop, so without this line the
 * agent connects, the routes exist, the dashboard is green and every packet a
 * connected device aims at the LAN is dropped by this host.
 *
 * Written whether or not it has a rule in it, for the reason the port file below
 * is one file: withdrawing an accept has to be an *update*, because a deletion
 * runs after the reload and the reload would re-read the copy still on disk.
 */
const routesTheMesh = mine.some(
  (spec) => runSetup(spec, INSTALLATION, catalog, fleet, everywhere)?.mesh?.agent !== undefined,
);
const forwardRules = renderNftForward(
  mine.some((spec) => (spec.egress ?? "internal") === "open"),
  routesTheMesh ? MESH_INTERFACE : undefined,
  mine.some((spec) => isRouted(spec) && (spec.egress ?? "internal") !== "host"),
);
const forwardFile = new RemoteFile("nft-forward-open", {
  host: sshTarget,
  sshArgs,
  path: NFT_FORWARD_PATH,
  content: forwardRules,
  mode: "644",
});

/**
 * Every service, built in dependency order.
 *
 * The order is what makes the map safe to read: by the time an entry is reached,
 * everything it depends on is already in it, so the `dependsOn` handed to Pulumi
 * is the real resource — the unit whose start command has returned — rather than
 * a name the engine is left to schedule around.
 */
const services = new Map<string, Service>();

/**
 * The OAuth2 clients the identity provider on this board registers, by the entry
 * that signs people in as each. Filled when the loop reaches the provider, which
 * every client here depends on, so a client's sealed environment can wait for
 * the registration that writes its secret.
 */
const registrations = new Map<string, KanidmClient>();
for (const spec of ordered) {
  // A rolling tag becomes a resource that resolves it; a pinned one passes
  // straight through, so a digest nobody is going to move costs no lookup and no
  // resource. Either way what reaches the quadlet is a digest: the plan shows a
  // digest changing, the restart follows from that change, and the previous
  // digest stays in state to roll back to.
  const image = spec.image.includes("@sha256:")
    ? spec.image
    : new ImageDigest(`${spec.name}-image`, { ref: spec.image }).digestRef;

  // What this service has to be started after, as the resources themselves. Both
  // derived edges resolve to an entry already built, because the order they were
  // walked in is the order they imply.
  const needs = dependencyNames(spec, catalog).map((name) => services.get(name)!);

  // The installation-shaped half of this service's configuration, composed by
  // the entry itself from the house and the roles beside it. Nothing here decides
  // what a particular service needs. Pure, so reading it costs nothing and it is
  // read before the secrets, one of which it can ask for.
  const setup = runSetup(spec, INSTALLATION, catalog, fleet, everywhere);

  // Read, seal, write — all three inside the resource. What reaches the state
  // file is ciphertext and a hash; the identity that opens it lives only on the
  // host, and the plaintext exists only inside the provider's own call.
  const needsSecrets = secretsPath(spec) !== null && spec.secretEnv !== undefined;
  // A generated credential is sealed for the board in the resource that makes
  // it, so an entry with an account on another service — or a file this deploy
  // draws the key material for — needs the identity for exactly the reason a
  // vault-read secret does.
  const generates = spec.metricsAccount !== undefined || (setup?.secretFiles?.length ?? 0) > 0;
  if ((needsSecrets || generates) && ageRecipient === undefined) {
    throw new Error(
      `${spec.name} needs secrets but ${sshTarget} has no ageRecipient — ` +
        "generate an identity on the host and record its public half",
    );
  }
  // A field is read from the service's own item unless the entry says otherwise.
  const item = spec.vaultItem ?? spec.name;
  // Ordered behind the same services the container is, because a credential can
  // be one of *them*: the gate's client secret exists only once the identity
  // provider it belongs to is running and the client has been registered against
  // it. With no edge here that read is a root of the graph — it runs in the first
  // seconds, fails by name, and takes down a run that had not yet started the
  // service which would have made the field answerable. This is what makes a
  // fresh installation's first `up` stop *at* the gate rather than before
  // anything.
  const registration = registrations.get(spec.name);
  const sealed =
    needsSecrets && ageRecipient
      ? new SealedEnv(
          `${spec.name}-env`,
          {
            vault,
            item,
            ...sealedFields(item, secretFields(spec)),
            ageRecipient,
            // A client's secret is written by its registration — on a first
            // deploy in this same run — and a new one re-seals in the run that
            // wrote it. The registration is an input, so it is an edge as well.
            ...(registration === undefined ? {} : { revision: registration.secretHash }),
          },
          { dependsOn: needs },
        )
      : undefined;

  /**
   * The units that fill a certificate directory an entry declared, created with
   * that service and removed with it — the declaration decides, not a name
   * matched here, and the pair is named after whoever declared it.
   *
   * Ordered after the proxy that fills the store, because the one-shot waits for
   * a certificate to appear in it and the proxy is what puts one there. The
   * proxy is deployed because a reader with no store to read from is one of the
   * gaps refused above.
   */
  const certSync =
    spec.certificates === undefined
      ? undefined
      : new CertSync(
          { host: sshTarget, sshArgs, proxy: catalog.proxy!.role, consumer: spec },
          { dependsOn: [services.get(catalog.proxy!.spec.name)!] },
        );

  const service = new Service(
    {
      host: sshTarget,
      spec,
      ramMb: host.ramMb,
      image,
      sealedEnv: sealed && { ciphertext: sealed.ciphertext, plaintextHash: sealed.plaintextHash },
      extraEnv: setup?.env,
      files: setup?.files,
      secretFiles: setup?.secretFiles,
      catalog,
      hub,
      // The same edges, as the resources themselves: a credential this service's
      // own resources generate is created by calling a service that is up.
      needs,
      ageRecipient,
      sshArgs,
    },
    // The network files have to be in place before anything joins one, and the
    // cert units before the first start of whatever wants them — or that start
    // has no certificate. A share has to be mounted before the container that
    // binds it, or podman creates the source directory and the service serves
    // whatever is in it, which is nothing.
    {
      dependsOn: [
        ...networks,
        ...needs,
        ...(certSync ? [certSync] : []),
        ...shares
          .filter((mount) => mount.consumers.includes(spec.name))
          .map((mount) => mounts.get(mount.unit)!),
      ],
    },
  );
  services.set(spec.name, service);

  // The identity provider registers every client the fleet declares — the board
  // it runs on is the one that reaches it on loopback, and a client on another
  // board reads the secret from the vault once this has run. Its admin password
  // is recovered first when the vault has none.
  if (catalog.identity !== undefined && catalog.identity.spec.name === spec.name) {
    const { admin: adminRole } = catalog.identity.role;
    const identityItem = spec.vaultItem ?? spec.name;
    const admin = new KanidmAdmin(
      `${spec.name}-admin`,
      {
        host: sshTarget,
        sshArgs,
        container: spec.name,
        recover: adminRole.recover,
        vault,
        item: identityItem,
        field: adminRole.passwordField,
      },
      { dependsOn: [service] },
    );
    const server = {
      host: sshTarget,
      sshArgs,
      port: spec.port,
      vault,
      admin: {
        account: adminRole.account,
        item: identityItem,
        field: adminRole.passwordField,
      },
    };
    if (INSTALLATION.signInDays !== undefined) {
      new KanidmSignIn(
        `${spec.name}-sign-in`,
        { ...server, seconds: INSTALLATION.signInDays * DAY_SECONDS },
        { dependsOn: [admin] },
      );
    }
    const fleetSpecs = fleetServices(INSTALLATION, SERVICES);
    for (const client of oidcRegistrations(fleetSpecs, identityItem, INSTALLATION.network.domain)) {
      const registration = new KanidmClient(
        `${client.service}-oidc-client`,
        {
          ...server,
          clientId: client.id,
          displayName: client.displayName,
          landing: client.landing,
          redirects: client.redirects,
          scopeMap: client.scopeMap,
          groups: client.groups,
          pkce: client.pkce,
          ...(client.shortUsername === undefined ? {} : { shortUsername: client.shortUsername }),
          ...(client.refreshSeconds === undefined ? {} : { refreshSeconds: client.refreshSeconds }),
          secret: client.secret,
        },
        // Side by side: one that fails stops its own service and no other.
        // Their vault writes take turns under `writeField`'s lock.
        { dependsOn: [admin] },
      );
      registrations.set(client.service, registration);
    }
  }
}

/**
 * The first account on a service that boots unclaimed, and the identity provider
 * its own broker federates to.
 *
 * Here rather than inside `Service` for the same reason a public DNS record is:
 * what it produces is a credential the *deploy* holds — the token the declarative
 * providers for that service's own state will authenticate with — and not a file
 * on the board. Nothing in the container's own resources reads it.
 *
 * Ordered after the service's unit, because an account is claimed by calling
 * something that answers, and the connector after the account because the call
 * that registers it carries the token the account resource returned. The issuer
 * comes from whichever entry claims the identity role, asked for the client the
 * connector is registered as — so neither end spells a URL and the two cannot
 * drift into naming different clients. A `connector` with no identity role
 * deployed is one of the gaps refused before any of this is built.
 */
for (const spec of mine) {
  const bootstrap = spec.bootstrapAccount;
  // The declarative half of the same service: state behind its own API, which
  // every call authenticates for with the token the account below returns. So an
  // entry that declares one without the other has nothing to authenticate as,
  // and that is a plan refused here rather than a provider configured with an
  // empty credential and a run that fails resource by resource.
  const mesh = runSetup(spec, INSTALLATION, catalog, fleet, everywhere)?.mesh;
  if (bootstrap === undefined) {
    if (mesh !== undefined) {
      throw new Error(
        `${spec.name} declares the state a deploy holds on its own API and no account for the ` +
          "deploy to claim — there is no token to authenticate those calls with",
      );
    }
    continue;
  }
  const account = new BootstrapAccount(
    `${spec.name}-account`,
    {
      host: sshTarget,
      sshArgs,
      // Loopback, because the service is talked to from the board rather than
      // from here — the same address its own configuration is written with.
      apiUrl: `http://127.0.0.1:${spec.port}`,
      api: bootstrap.api,
      // The account's address is derived, the same as the hub account's: it
      // identifies a machine account nobody reads mail at, and it is also the
      // local login a person signs in with when the token has to be replaced.
      email: deployedAccountEmail(spec, INSTALLATION.network.domain),
      name: bootstrap.name,
      tokenDays: bootstrap.tokenDays,
      vault,
      token: bootstrap.token,
    },
    { dependsOn: [services.get(spec.name)!] },
  );
  if (bootstrap.connector !== undefined) {
    new BootstrapConnector(
      `${spec.name}-connector`,
      {
        host: sshTarget,
        sshArgs,
        apiUrl: `http://127.0.0.1:${spec.port}`,
        api: bootstrap.api,
        accessToken: account.accessToken,
        name: bootstrap.connector.name,
        clientId: bootstrap.connector.clientId,
        issuer: catalog.identity!.role.issuer(
          serviceOrigin(catalog.identity!.spec, INSTALLATION.network.domain),
          bootstrap.connector.clientId,
        ),
        vault,
        secret: bootstrap.connector.secret,
      },
      { dependsOn: [account] },
    );
  }
  if (mesh !== undefined && !SKIP_MESH) {
    // The public vhost, not the loopback the two resources above use: the
    // bridged provider is a plugin process running where this program runs, so
    // it dials the coordinator the way anything off the board does. That is the
    // one thing in this stack that needs a route to that name from the deploy
    // machine — see `netbird.ts` for the trade.
    declareMesh({
      name: spec.name,
      origin: serviceOrigin(spec, INSTALLATION.network.domain),
      token: account.accessToken,
      state: mesh,
      // The one half of that file which is not an API call: the routing peer is
      // this board's own agent, enrolled over ssh with a key sealed for its age
      // identity, the way every other device resource reaches a machine.
      board: { host: sshTarget, sshArgs, ageRecipient },
    });
  }
}

/**
 * One route file per remote — a vhost to a machine the board does not run, so
 * there is no unit, no cap and nothing else to build for it. `dependsOn` names
 * nothing: a route file needs nothing running to be written, the same as a
 * service's own. A host has remotes only when it runs the proxy, so there is
 * always a watched directory to write into.
 *
 * A service moved off the proxy's board keeps its route's path but loses the
 * `Service` that parented it, so without the alias the new route is a second
 * resource on the same file: Pulumi creates it, then deletes the old one last,
 * and the delete removes the file — the vhost answered 404 behind a clean `up`.
 * Aliased, the move is an update of one file; `Service` aliases the other way.
 */
for (const remote of catalog.remotes) {
  new RemoteFile(
    `${remote.name}-route`,
    {
      host: sshTarget,
      sshArgs,
      path: catalog.proxy!.role.routePath(remote),
      content: catalog.proxy!.role.route(remote, {
        domain: INSTALLATION.network.domain,
        publicHosts: INSTALLATION.publicHosts,
        gate: catalog.gate,
      })!,
      mode: "644",
    },
    { aliases: [{ parent: pulumi.createUrn(remote.name, SERVICE_TYPE) }] },
  );
}

/**
 * One Cloudflare A record per `publicDns: true` vhost — service or remote —
 * pointing at the same address the LAN's own record does: the board the proxy
 * runs on. Never proxied through Cloudflare: its HTTP proxy would front a LAN
 * address Cloudflare cannot reach anyway, and TLS terminates on the board, not
 * at Cloudflare's edge. ttl 120 so a moved address propagates in minutes.
 *
 * The zone is looked up once for the host rather than per record: the lookup is
 * a provider invoke, so it is a Cloudflare round-trip every time this file is
 * evaluated, and twenty of them would be twenty. Nothing looks it up at all on
 * a host with no public name, which is also what keeps such a stack's preview
 * free of the API entirely.
 *
 * No `dependsOn`: a DNS record needs nothing running to be correct, the same
 * as a route file.
 */
const publicNames = publicRecords(catalog, INSTALLATION.network, INSTALLATION.publicHosts);
const wanNames = wanRecords(catalog, INSTALLATION.network, INSTALLATION.publicHosts);
// The zone's other records go with its A records, on the proxy's stack alone.
const zoneRecords = catalog.proxy === undefined ? [] : (INSTALLATION.records ?? []);
if (publicNames.length > 0 || wanNames.length > 0 || zoneRecords.length > 0) {
  const { zoneId } = cloudflare.getZoneOutput({
    filter: { name: INSTALLATION.network.domain },
  });
  for (const record of publicNames) {
    new cloudflare.DnsRecord(`${record.name}-dns`, {
      zoneId,
      name: record.fqdn,
      type: "A",
      content: record.content,
      ttl: 120,
      proxied: false,
      comment: "keel",
    });
  }

  for (const record of zoneRecords) {
    new cloudflare.DnsRecord(zoneRecordKey(record), {
      zoneId,
      name: zoneRecordName(record, INSTALLATION.network.domain),
      type: record.type,
      content: record.content,
      ...(record.priority === undefined ? {} : { priority: record.priority }),
      ttl: 120,
      proxied: false,
      comment: "keel",
    });
  }

  /**
   * The WAN-facing half, handed to the board rather than declared here.
   *
   * Their content is the house's public address, which the ISP changes without
   * anybody deploying — so a record written by this program would be correct
   * until it silently was not, and the moment it went stale is the moment
   * somebody away from home needed it. `keel-ddns.timer` keeps them true every
   * quarter hour; this writes down which names it owns and hands over the
   * credential. One owner per record: the LAN-pointing ones above are this
   * program's, these are the board's, and neither writes the other's.
   */
  new RemoteFile("keel-ddns-config", {
    host: sshTarget,
    sshArgs,
    path: DDNS_CONFIG_PATH,
    content: zoneId.apply((zone) => renderDdnsConfig(zone, wanNames)),
    mode: "644",
  });
  if (wanNames.length > 0) {
    if (ageRecipient === undefined) {
      throw new Error(
        `${sshTarget} serves a WAN-facing name but has no ageRecipient — ` +
          "generate an identity on the host and record its public half",
      );
    }
    const ddnsToken = new SealedEnv("keel-ddns-env", {
      vault,
      item: CLOUDFLARE_ITEM,
      fields: { CF_TOKEN: CLOUDFLARE_FIELD },
      ageRecipient,
    });
    new SecretFile("keel-ddns-secret", {
      host: sshTarget,
      sshArgs,
      path: `${DDNS_SECRETS_PATH}.age`,
      ciphertext: ddnsToken.ciphertext,
      plaintextHash: ddnsToken.plaintextHash,
    });
  }
}

/**
 * Every port the deployed set asks for, in one file for the host.
 *
 * One file rather than one per service, because `nft -f` merges and Pulumi runs
 * deletions after updates. A retired service's own drop-in would still be on
 * disk when the reload below re-reads the glob — so the reload run to close that
 * port would re-admit it, and it would stay open until the next reload or the
 * next boot. Retiring a service is an update of this file, in the same run that
 * reloads from it.
 *
 * Written even when the set asks for no port at all, which is the last version of
 * the same bug: a body of "nothing" that became an absent file would be a
 * deletion, and the reload it was meant to precede would re-read the file still
 * on disk and re-admit every port in it.
 */
// The proxy answers the internet only where a vhost has opted out of the
// allowlist; `publicProxyIngress` derives that rather than the committed entry
// declaring it, so a clone with no public name keeps :443 on the LAN.
const publicProxy = publicProxyIngress(catalog, INSTALLATION.publicHosts);
// The deployed set as the packet filter sees it: the proxy's entry with the
// world-facing rule folded in where one is owed. Both the file and the kernel's
// expected sets are rendered from this one list, so the two can never disagree
// about which ports were asked for.
const admitted =
  publicProxy === null
    ? mine
    : mine.map((spec) => (spec.name === publicProxy.name ? publicProxy : spec));
const portRules = renderNftServices(admitted, INSTALLATION.network.lanAddress, peers);
const portsFile = new RemoteFile("nft-services", {
  host: sshTarget,
  sshArgs,
  path: NFT_SERVICES_PATH,
  content: portRules,
  mode: "644",
});

// Guards whatever the ports above open to the internet, and nothing when they
// open nothing.
const guardRules = renderNftGuard(
  admitted.some(
    (spec) => (spec.ingress?.worldTcp ?? []).length + (spec.ingress?.worldUdp ?? []).length > 0,
  ),
);
const guardFile = new RemoteFile("nft-world-guard", {
  host: sshTarget,
  sshArgs,
  path: NFT_GUARD_PATH,
  content: guardRules,
  mode: "644",
});

// One reload for the whole packet filter, because only a reload can close a
// port: `nft -f` merges a re-declared set, so re-applying a file that no longer
// names a port leaves it in the kernel. `nftables.service`'s ExecReload flushes
// the ruleset and re-reads it from `/etc/sysconfig/nftables.conf`, which re-runs
// the `/etc/keel/nft.d/*.nft` glob — the drop-ins that remain, and only those.
//
// Triggered by what the *kernel* holds and not only by the bodies it was
// rendered from. A file whose bytes are unchanged still has to reach a table
// that was built before it existed — which is every board booting a fresh
// image, and is how this board came up with :443 dropped behind a clean deploy.
// `sets` is the deployed set's ports in the form the provider reads them back
// in; `trigger` is the bodies, for the forward chain's rules, which are rules
// rather than set elements and have nothing in a set to be compared against.
//
// The unit belongs to the image, so this resource reloads it and never stops it:
// the provider's `delete` leaves the filter running.
new PacketFilter(
  "nftables",
  {
    host: sshTarget,
    sshArgs,
    sets: nftSetElements(admitted, INSTALLATION.network.lanAddress, peers),
    trigger: createHash("sha256")
      .update([portRules, forwardRules, guardRules].join("\n"))
      .digest("hex"),
  },
  { dependsOn: [portsFile, forwardFile, guardFile] },
);

/**
 * Backups, for a host that says it has somewhere to put them. The snapshot set is
 * the whole catalog's state directories rather than the subset this host deploys:
 * a path that does not exist on the board is skipped at run time, and a backup
 * that covered less than the host holds because its list was narrowed for a
 * while would be a backup nobody would notice was thin.
 */
const unbacked = unbackedServices(INSTALLATION, SERVICES, hostName);
if (unbacked.length > 0) {
  pulumi.log.warn(
    `${hostName} keeps state for ${unbacked.join(", ")} and takes no backups — set backup: true ` +
      "on the host, or that state is in no snapshot",
  );
}
if (host.backup === true) {
  if (ageRecipient === undefined) {
    throw new Error(
      `${sshTarget} states backup: true but has no ageRecipient — ` +
        "generate an identity on the host and record its public half",
    );
  }
  const sealed = new SealedEnv("keel-backup-env", {
    vault,
    item: BACKUP_VAULT_ITEM,
    ...sealedFields(BACKUP_VAULT_ITEM, resolveSecretRefs(BACKUP_VAULT_ITEM, BACKUP_SECRET_ENV)),
    ageRecipient,
  });
  new KeelBackup(
    "keel-backup",
    {
      host: sshTarget,
      config: renderBackupConfig({
        target: INSTALLATION.backup,
        set: backupSet(SERVICES),
        image: RESTIC_IMAGE,
      }),
      sealedEnv: { ciphertext: sealed.ciphertext, plaintextHash: sealed.plaintextHash },
      secretsPath: BACKUP_SECRETS_PATH,
      sshArgs,
    },
    // The target's own host is in the file keel-hosts.service resolved from —
    // named rather than addressed, on the router's own USB share — so the
    // backup's first run wants that name in /etc/hosts before it calls
    // getaddrinfo on it.
    { dependsOn: [hostsUnit] },
  );
}
