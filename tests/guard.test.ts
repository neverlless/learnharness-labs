import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Exec } from "../src/types.ts";
import { resolveBins, candidateSockets, detectEngine, createEndpoint, assertLabKubeconfig, cleanExec, identifyEngine, GuardError, NO_ENGINE } from "../src/runtime/guard.ts";

const HOME = "/Users/u";
const LABS = "/data/labs";
const DOCKER = "/opt/homebrew/bin/docker";
const ORB_SOCK = `${HOME}/.orbstack/run/docker.sock`;
const DD_SOCK = `${HOME}/.docker/run/docker.sock`;
const COLIMA_SOCK = `${HOME}/.colima/default/docker.sock`;
const orbConfig = readFileSync(new URL("./fixtures/orb-config.txt", import.meta.url), "utf8");
const orbInfo = JSON.parse(readFileSync(new URL("./fixtures/docker-info-orbstack.json", import.meta.url), "utf8"));
const GiB = 1024 ** 3;
const INFO: Record<string, object> = {
  orbstack: orbInfo,
  "docker-desktop": { Name: "docker-desktop", OperatingSystem: "Docker Desktop", MemTotal: 8 * GiB },
  colima: { Name: "colima", OperatingSystem: "Ubuntu 24.04 LTS", MemTotal: 2 * GiB },
  "rancher-desktop": { Name: "lima-rancher-desktop", OperatingSystem: "Alpine Linux v3.20", MemTotal: 6 * GiB },
  linux: { Name: "user-vm", OperatingSystem: "Ubuntu 24.04.1 LTS", MemTotal: 16 * GiB },
};

/** sockets: socket path -> INFO key (or null for a dead socket). Every docker call must pin -H unix://<sock>. */
function fakeExec(sockets: Record<string, string | null>, calls: string[][] = []): Exec {
  return async (bin, argv) => {
    calls.push([bin, ...argv]);
    const ok = { code: 0, stderr: "", timedOut: false, truncated: false };
    if (bin.endsWith("/docker")) {
      assert.equal(argv[0], "-H");
      const key = sockets[argv[1]!.replace(/^unix:\/\//, "")];
      if (!key) return { ...ok, code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
      return { ...ok, stdout: JSON.stringify(INFO[key]) };
    }
    if (bin.endsWith("/orb")) return { ...ok, stdout: orbConfig };
    throw new Error(`unexpected ${bin}`);
  };
}
const present = (...paths: string[]) => (p: string) => paths.includes(p);
const withBins = (...socks: string[]) => present(DOCKER, "/opt/homebrew/bin/orb", ...socks);

test("resolveBins finds homebrew docker with minimal PATH", () => {
  const b = resolveBins(HOME, (p) => p === DOCKER);
  assert.equal(b.docker, DOCKER);
  assert.ok(b.missing.includes("k3d"));
  assert.ok(!b.missing.includes("docker"));
});

test("resolveBins prefers ~/.orbstack/bin and falls back to /usr/bin", () => {
  assert.equal(resolveBins(HOME, (p) => p === `${HOME}/.orbstack/bin/docker` || p === "/usr/local/bin/docker").docker, `${HOME}/.orbstack/bin/docker`);
  assert.equal(resolveBins(HOME, (p) => p === "/usr/bin/docker").docker, "/usr/bin/docker");
});

test("identifyEngine from docker info", () => {
  assert.equal(identifyEngine(orbInfo), "orbstack");
  assert.equal(identifyEngine(INFO["docker-desktop"]!), "docker-desktop");
  assert.equal(identifyEngine(INFO.colima!), "colima");
  assert.equal(identifyEngine({ Name: "colima-work" }), "colima");
  assert.equal(identifyEngine(INFO["rancher-desktop"]!), "rancher-desktop");
  assert.equal(identifyEngine(INFO.linux!), "docker");
});

test("detectEngine picks the OrbStack socket first", async () => {
  const calls: string[][] = [];
  const e = await detectEngine(fakeExec({ [ORB_SOCK]: "orbstack", [DD_SOCK]: "docker-desktop" }, calls), DOCKER, HOME, { exists: present(ORB_SOCK, DD_SOCK) });
  assert.deepEqual(e, { kind: "orbstack", socket: ORB_SOCK, memTotalMiB: Math.floor(orbInfo.MemTotal / 1048576) });
  assert.deepEqual(calls, [[DOCKER, "-H", `unix://${ORB_SOCK}`, "info", "--format", "{{json .}}"]]);
});

test("detectEngine skips a dead socket and finds Docker Desktop via OperatingSystem", async () => {
  const e = await detectEngine(fakeExec({ [ORB_SOCK]: null, [DD_SOCK]: "docker-desktop" }), DOCKER, HOME, { exists: present(ORB_SOCK, DD_SOCK) });
  assert.deepEqual(e, { kind: "docker-desktop", socket: DD_SOCK, memTotalMiB: 8192 });
});

test("candidateSockets order, incl. Docker Desktop for Linux", () => {
  assert.deepEqual(candidateSockets("/home/u", { XDG_RUNTIME_DIR: "/run/user/1000" }), [
    "/home/u/.orbstack/run/docker.sock", "/home/u/.docker/run/docker.sock", "/home/u/.docker/desktop/docker.sock",
    "/home/u/.colima/default/docker.sock", "/home/u/.colima/docker.sock", "/home/u/.rd/docker.sock", "/var/run/docker.sock", "/run/user/1000/docker.sock",
  ]);
  assert.ok(!candidateSockets("/home/u", { XDG_RUNTIME_DIR: "relative" }).some((s) => s.includes("relative")));
});

test("detectEngine finds Colima and Rancher Desktop", async () => {
  assert.equal((await detectEngine(fakeExec({ [COLIMA_SOCK]: "colima" }), DOCKER, HOME, { exists: present(COLIMA_SOCK) })).kind, "colima");
  const rd = `${HOME}/.rd/docker.sock`;
  assert.equal((await detectEngine(fakeExec({ [rd]: "rancher-desktop" }), DOCKER, HOME, { exists: present(rd) })).kind, "rancher-desktop");
});

test("detectEngine generic Linux socket, incl. rootless XDG_RUNTIME_DIR", async () => {
  assert.deepEqual(await detectEngine(fakeExec({ "/var/run/docker.sock": "linux" }), DOCKER, "/home/u", { exists: present("/var/run/docker.sock") }),
    { kind: "docker", socket: "/var/run/docker.sock", memTotalMiB: 16384 });
  const xdg = "/run/user/1000/docker.sock";
  const e = await detectEngine(fakeExec({ [xdg]: "linux" }), DOCKER, "/home/u", { exists: present(xdg), env: { XDG_RUNTIME_DIR: "/run/user/1000" } });
  assert.equal(e.socket, xdg);
});

test("detectEngine with a specific engine setting skips other engines", async () => {
  const e = await detectEngine(fakeExec({ [ORB_SOCK]: "orbstack", [COLIMA_SOCK]: "colima" }), DOCKER, HOME, { engine: "colima", exists: present(ORB_SOCK, COLIMA_SOCK) });
  assert.equal(e.kind, "colima");
  await assert.rejects(detectEngine(fakeExec({ [ORB_SOCK]: "orbstack" }), DOCKER, HOME, { engine: "docker-desktop", exists: present(ORB_SOCK) }),
    (err: GuardError) => err.reasons[0] === "No running docker-desktop Docker engine found." && /is orbstack/.test(err.reasons[1]!));
});

test("detectEngine ignores ambient DOCKER_HOST / DOCKER_CONTEXT", async () => {
  const calls: string[][] = [];
  const env = { DOCKER_HOST: "tcp://10.0.0.5:2375", DOCKER_CONTEXT: "prod" };
  const e = await detectEngine(fakeExec({ [ORB_SOCK]: "orbstack" }, calls), DOCKER, HOME, { exists: present(ORB_SOCK), env });
  assert.equal(e.socket, ORB_SOCK);
  assert.ok(calls.every((c) => !c.join(" ").includes("10.0.0.5") && !c.includes("prod")));
});

test("dockerSocket override: unix:// used as-is, tcp/ssh/npipe refused", async () => {
  const custom = "/opt/sock/docker.sock";
  const e = await detectEngine(fakeExec({ [custom]: "linux" }), DOCKER, HOME, { dockerSocket: `unix://${custom}`, exists: () => false });
  assert.equal(e.socket, custom);
  for (const bad of ["tcp://127.0.0.1:2375", "ssh://user@prod.example.com", "npipe:////./pipe/docker_engine", "unix://relative.sock", "/var/run/docker.sock"]) {
    await assert.rejects(detectEngine(fakeExec({}), DOCKER, HOME, { dockerSocket: bad }), GuardError, bad);
  }
});

test("no engine: neutral reason", async () => {
  await assert.rejects(detectEngine(fakeExec({}), DOCKER, HOME, { exists: () => false }), (e: GuardError) => e.reasons[0] === NO_ENGINE);
  await assert.rejects(createEndpoint(fakeExec({}), HOME, LABS, { exists: () => false }), (e: GuardError) => /docker CLI not found/.test(e.reasons[0]!));
});

test("createEndpoint orbstack: -H socket, LAN exposure read", async () => {
  const exec = fakeExec({ [ORB_SOCK]: "orbstack" });
  const ep = await createEndpoint(exec, HOME, LABS, { exists: withBins(ORB_SOCK) });
  assert.equal(ep.kind, "orbstack");
  assert.equal(ep.socket, ORB_SOCK);
  assert.deepEqual(ep.dockerArgs, ["-H", `unix://${ORB_SOCK}`]);
  assert.equal(ep.machinesAllowed, false);
  assert.equal(ep.labsDir, LABS);
  assert.equal(ep.exec, exec);
});

test("machines allowed only on OrbStack with LAN exposure off", async () => {
  const off = orbConfig.replace("machines.expose_ports_to_lan: true", "machines.expose_ports_to_lan: false");
  const lanOff = (inner: Exec): Exec => async (bin, argv, o) => {
    const r = await inner(bin, argv, o);
    return bin.endsWith("/orb") ? { ...r, stdout: off } : r;
  };
  assert.equal((await createEndpoint(lanOff(fakeExec({ [ORB_SOCK]: "orbstack" })), HOME, LABS, { exists: withBins(ORB_SOCK) })).machinesAllowed, true);
  const calls: string[][] = [];
  const dd = await createEndpoint(lanOff(fakeExec({ [DD_SOCK]: "docker-desktop" }, calls)), HOME, LABS, { exists: withBins(DD_SOCK) });
  assert.equal(dd.machinesAllowed, false);
  assert.ok(!calls.some((c) => c[0]!.endsWith("/orb")), "orb is not consulted for other engines");
});

test("kubeconfig with remote server refused", () => {
  const kc = (server: string) => () => `apiVersion: v1\nclusters:\n- name: c\n  cluster:\n    server: ${server}\n`;
  const p = `${LABS}/abcd1234/kubeconfig`;
  assert.throws(() => assertLabKubeconfig(p, LABS, kc("https://prod.example.com:6443")), GuardError);
  assertLabKubeconfig(p, LABS, kc("https://127.0.0.1:53211"));
  assertLabKubeconfig(p, LABS, kc("https://0.0.0.0:53211"));
  assert.throws(() => assertLabKubeconfig("/Users/u/.kube/config", LABS, kc("https://127.0.0.1:1")), GuardError);
  assert.throws(() => assertLabKubeconfig(`${LABS}/../x/kubeconfig`, LABS, kc("https://127.0.0.1:1")), GuardError);
  assert.throws(() => assertLabKubeconfig(p, LABS, () => "apiVersion: v1\nclusters: []\n"), GuardError);
});

test("cleanExec runs with LANG C.UTF-8", async () => {
  const exec = cleanExec({ docker: "/opt/homebrew/bin/docker" }, HOME);
  const r = await exec(process.execPath, ["-e", "console.log(process.env.LANG)"], { timeoutMs: 5000 });
  assert.equal(r.stdout.trim(), "C.UTF-8");
});

test("ambient KUBECONFIG / DOCKER_HOST / DOCKER_CONTEXT ignored", async () => {
  const ambient = { KUBECONFIG: "/tmp/work", DOCKER_HOST: "tcp://10.0.0.5:2375", DOCKER_CONTEXT: "prod" };
  Object.assign(process.env, ambient);
  try {
    const exec = cleanExec({ docker: "/opt/homebrew/bin/docker" }, HOME);
    const r = await exec(process.execPath, ["-e", "console.log([process.env.KUBECONFIG, process.env.DOCKER_HOST, process.env.DOCKER_CONTEXT].join())"], { timeoutMs: 5000 });
    assert.equal(r.stdout.trim(), ",,");
  } finally {
    for (const k of Object.keys(ambient)) delete process.env[k];
  }
});
