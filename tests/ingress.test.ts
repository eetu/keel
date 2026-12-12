/**
 * What the packet filter admits and what the proxy routes, held to the rules a
 * wrong file would break silently.
 */

import { describe, expect, it } from "vitest";

import { renderTraefikRoute } from "../src/adapters/traefik";
import { INSTALLATION } from "../src/config/installation";
import { SERVICES } from "../src/config/services";
import { catalogOf, consolePeers, runSetup, subdomainOf } from "../src/config/spec";
import type { Installation } from "../src/config/types";
import { renderAll } from "../src/render";
import {
  NFT_SERVICES_PATH,
  nftSetElements,
  renderNftPorts,
  renderNftServices,
} from "../src/render/nftPorts";
import { chainMiddlewares, routerMiddlewares } from "./routeYaml";

const CATALOG = catalogOf(SERVICES);

/** The proxy's own files, composed by the entry that claims the proxy role. */
const traefikFiles = (): Record<string, string> => {
  const setup = runSetup(CATALOG.proxy!.spec, INSTALLATION, CATALOG);
  expect(setup?.files, "traefik").toBeDefined();
  return Object.fromEntries((setup?.files ?? []).map((file) => [file.name, file.content]));
};

describe("ports the packet filter admits", () => {
  it("asks for nothing on behalf of a service behind the proxy", () => {
    // Everything with a vhost is reached through Traefik's 443. A port for one
    // of them would be a port opened to something nothing dials.
    for (const spec of SERVICES) {
      if (subdomainOf(spec) !== null && spec.ingress === undefined) {
        expect(renderNftPorts(spec), spec.name).toBeNull();
      }
    }
  });

  it("opens 80 nowhere", () => {
    // DNS-01 needs no HTTP challenge, which is the documented reason for
    // choosing this proxy. A redirect would be the only other excuse, and there
    // is no entry point to redirect from.
    for (const candidate of SERVICES) {
      expect(renderNftPorts(candidate) ?? "", candidate.name).not.toMatch(/\b80\b/);
    }
    // An entry point's address, not the substring: the proxy's own ping endpoint
    // binds :9080, and a check for `:80` would read that as port 80.
    expect(traefikFiles().static).not.toMatch(/address:\s*"[^"]*:80"/);
  });

  it("is one file for the host, written even when it admits nothing, in the glob the image reads", () => {
    // `nft -f` merges and Pulumi deletes after it updates, so a per-service file
    // belonging to a retired service would still be on disk when the reload
    // re-reads the glob — and that reload would re-admit the port it was run to
    // close. One file makes retiring a service an update of what the reload
    // reads; a body of "no rules" that became an absent file would be a
    // deletion again. Sorted by name, because the body is the reload's trigger
    // and a flush takes every other table on the box with it.
    const body = renderNftServices(SERVICES);
    for (const candidate of SERVICES) {
      const own = renderNftPorts(candidate);
      if (own !== null) expect(body, candidate.name).toContain(own);
    }
    expect(renderNftServices([...SERVICES].reverse())).toBe(body);
    const quiet = renderNftServices(SERVICES.filter((s) => s.ingress === undefined));
    expect(quiet).not.toContain("elements =");
    expect(quiet.startsWith("#")).toBe(true);
    const conf = renderAll().tree.get("/etc/sysconfig/nftables.conf")?.content ?? "";
    expect(conf).toContain('include "/etc/keel/nft.d/*.nft"');
    expect(NFT_SERVICES_PATH.startsWith("/etc/keel/nft.d/")).toBe(true);
    // After the ranges keel-firstboot writes, so an address set exists before a
    // port set is matched against it.
    expect(NFT_SERVICES_PATH > "/etc/keel/nft.d/10-ranges.nft").toBe(true);
  });
});

describe("the proxy's routes", () => {
  it("name no middleware nothing defines", () => {
    // A route naming a middleware the proxy has no definition for is a router
    // Traefik refuses to build: the vhost fails closed, silently. The shared two
    // live in the proxy's own dynamic file; the chain a gated route names is
    // defined in the same file as the router, and its leaf is the shared one.
    const shared = [...traefikFiles().middlewares.matchAll(/^ {4}([\w-]+):$/gm)].map((m) => m[1]);
    expect(shared).toContain("internal-only");
    expect(shared).toContain("sso-auth");
    for (const spec of SERVICES) {
      const route = renderTraefikRoute(spec, {
        domain: INSTALLATION.network.domain,
        publicHosts: INSTALLATION.publicHosts,
        gate: CATALOG.gate,
      });
      if (route === null) continue;
      const own = [...route.matchAll(/^ {4}([\w-]+):$/gm)].map((m) => m[1]);
      for (const name of [...routerMiddlewares(route), ...chainMiddlewares(route)]) {
        expect([...shared, ...own], `${spec.name}: ${name}`).toContain(name);
      }
    }
  });
});

describe("what the kernel is checked against", () => {
  /** Two entries overlapping on a port and a set, plus one that asks for nothing. */
  const specs = [
    { ...SERVICES[0], name: "b", ingress: { lanTcp: [443, 53], meshUdp: [53] } },
    { ...SERVICES[0], name: "a", ingress: { lanTcp: [53, 22000] } },
    { ...SERVICES[0], name: "c", ingress: undefined },
  ];

  it("names every set the image declares, empty ones included", () => {
    // An empty set is the whole point of the comparison. A board whose ports
    // were never applied answers with nothing in `lan_tcp`, and a desired string
    // that left an unused set out would match that answer exactly — which is the
    // silence this resource exists to break.
    const lines = nftSetElements(specs).split("\n");
    expect(lines.map((line) => line.slice(0, line.indexOf("=")))).toEqual([
      "lan_tcp",
      "lan_udp",
      "mesh_tcp",
      "mesh_udp",
      "world_tcp",
      "world_udp",
      "proxy_tcp",
      "proxy4",
      "fleet4",
    ]);
    expect(lines).toContain("world_tcp=");
  });

  it("admits exactly the boards the console is sent to, in the order the kernel answers", () => {
    // One list feeds both: a peer named in the console's targets and missing
    // from fleet4 is a board sending every line into a drop rule. The order is a
    // string sort because that is how the provider sorts `nft -j`'s addresses,
    // and any other order is a reload on every deploy.
    const peers = ["192.0.2.30", "192.0.2.4", "192.0.2.4"];
    expect(nftSetElements(specs, "", peers).split("\n")).toContain("fleet4=192.0.2.30, 192.0.2.4");
    expect(renderNftServices(specs, "", peers)).toContain(
      "set fleet4 { type ipv4_addr; elements = { 192.0.2.30, 192.0.2.4 } }",
    );
    expect(nftSetElements(specs).split("\n")).toContain("fleet4=");
    expect(renderNftServices(specs)).not.toContain("fleet4");
    expect(() => renderNftServices(specs, "", ["raspo"])).toThrow(/IPv4/);
  });

  it("names the proxy's address only where a routed port needs it", () => {
    // proxy4 is what proxy_tcp answers; on a board with no routed service both
    // are empty, so the reading a board without either set gives matches.
    expect(nftSetElements(specs, "192.0.2.1").split("\n")).toContain("proxy4=");
    const routed = [{ ...SERVICES[0]!, ingress: { proxyTcp: [4533] } }];
    const lines = nftSetElements(routed, "192.0.2.1").split("\n");
    expect(lines).toContain("proxy_tcp=4533");
    expect(lines).toContain("proxy4=192.0.2.1");
    expect(renderNftServices(routed, "192.0.2.1")).toContain("elements = { 192.0.2.1 }");
    expect(() => renderNftServices(routed, "")).toThrow(/IPv4/);
  });

  it("is the union, deduplicated and sorted, whatever order the catalog is in", () => {
    // The file is sorted by service and this by port, and they have to agree
    // about the set either way: this value is compared against what a kernel
    // hands back, where a service's name has never existed.
    expect(nftSetElements(specs)).toContain("lan_tcp=53, 443, 22000");
    expect(nftSetElements(specs)).toBe(nftSetElements([...specs].reverse()));
  });

  it("asks for exactly the ports the file writes", () => {
    // Two renderings of one list, and nothing but this holds them together. A
    // drift between them is a resource asking for a port the file never wrote,
    // which reloads the filter on every deploy and never converges.
    const peers = ["192.0.2.4"];
    const file = renderNftServices(specs, "", peers);
    for (const line of nftSetElements(specs, "", peers).split("\n")) {
      const set = line.slice(0, line.indexOf("="));
      const ports = line.slice(line.indexOf("=") + 1);
      if (ports === "") {
        expect(file, set).not.toContain(`set ${set} `);
        continue;
      }
      for (const port of ports.split(", ")) {
        expect(file, `${set} ${port}`).toMatch(new RegExp(`set ${set} \\{[^}]*\\b${port}\\b`));
      }
    }
  });
});

describe("the boards a kernel console goes to", () => {
  const fleet = (hosts: Installation["hosts"]): Installation => ({ ...INSTALLATION, hosts });

  it("is every other board with an address, never the board itself", () => {
    // Symmetric: each board admits exactly the boards that send to it, because
    // both are this one list read from the other end.
    const installation = fleet({
      a: { ramMb: 1024, address: "192.0.2.10" },
      b: { ramMb: 1024, address: "192.0.2.2" },
      c: { ramMb: 1024 },
    });
    expect(consolePeers(installation, "a")).toEqual(["192.0.2.2"]);
    expect(consolePeers(installation, "b")).toEqual(["192.0.2.10"]);
  });

  it("is nobody for a board without an address", () => {
    // Its peers would have no address to admit it from, so every line it sent
    // would fall into their drop rule.
    const installation = fleet({
      a: { ramMb: 1024 },
      b: { ramMb: 1024, address: "192.0.2.2" },
    });
    expect(consolePeers(installation, "a")).toEqual([]);
  });
});
