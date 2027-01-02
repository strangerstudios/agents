// Real-jail regression tests: symlink plants in the workspace or io dir and loopback bypass forms must not
// reach the host. Skipped where bubblewrap or a systemd user manager is unavailable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LineTail } from "../worker/lib/run-job.mjs";
import { readRegularNoFollow } from "../worker/lib/safe-fs.mjs";

const ROOT = join(import.meta.dirname, "..");
const JAIL = join(ROOT, "worker", "jail", "jail-run.sh");

function jailAvailable(): string | null {
  if (spawnSync("bwrap", ["--version"]).status !== 0) return "bwrap not installed";
  if (spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "true"]).status !== 0) return "no systemd user manager";
  if (spawnSync("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "true"]).status !== 0) return "unprivileged user namespaces unavailable";
  return null;
}
const skip = jailAvailable();

function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jail-escape-")));
  const hostHome = join(dir, "host-home");
  mkdirSync(join(hostHome, ".config"), { recursive: true });
  writeFileSync(join(hostHome, ".config", "agents-worker.env"), "STRANGER_AGENTS_WORKER_KEY=fg_do_not_leak\n");
  const ws = join(dir, "ws");
  mkdirSync(ws);
  const state = join(dir, "state");
  return { dir, hostHome, ws, state, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function jail(args: string[], cmd: string, env: Record<string, string> = {}) {
  const r = spawnSync(JAIL, [...args, "--", "/bin/sh", "-c", cmd], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("jail HOME and run files live in the worker state dir; a planted .jail-home symlink is ignored", { skip: skip ?? false }, () => {
  const t = setup();
  try {
    symlinkSync(t.hostHome, join(t.ws, ".jail-home"));
    const io = join(t.state, "io");
    const r = jail(["--workspace", t.ws, "--state", join(t.state, "ws"), "--io", io, "--egress-log", join(t.state, "egress.log")],
      'echo hi > "$HOME/x"; ls -a "$HOME"; cat /work/.jail-home/.config/agents-worker.env 2>&1 | head -1; ' +
      'find /home /work /job /tmp /run /opt -name .credentials.json 2>/dev/null; echo "creds-scan-done"; ' +
      'ln -s /etc/passwd /job/progress; ln -s /etc/passwd /job/result.json; mkfifo /job/fifo', { JOBS_STATE_DIR: t.state });
    assert.equal(r.code, 0, r.err);
    assert.ok(existsSync(join(t.state, "ws", "home", "x")), "HOME is the worker-owned state dir");
    assert.deepEqual(readdirSync(t.hostHome), [".config"], "nothing written through the planted symlink");
    assert.match(r.out, /No such file|not found|cannot/i, "the host home is not reachable through the old .jail-home path");
    assert.doesNotMatch(r.out, /fg_do_not_leak/);
    assert.match(r.out, /^creds-scan-done$/m);
    assert.doesNotMatch(r.out.split("creds-scan-done")[0], /\.credentials\.json/, "no credentials file anywhere in the jail");
    // The worker's readers refuse the symlinks the job left in its io dir.
    assert.throws(() => readRegularNoFollow(join(io, "result.json"), { maxBytes: 1024 }), /symlink/);
    assert.deepEqual(new LineTail(join(io, "progress")).read(), []);
    assert.deepEqual(new LineTail(join(io, "fifo")).read(), []);
  } finally {
    t.cleanup();
  }
});

test("jail-run refuses a symlinked workspace, a symlinked state dir, and a state or io dir inside the workspace", { skip: skip ?? false }, () => {
  const t = setup();
  try {
    symlinkSync(t.ws, join(t.dir, "ws-link"));
    let r = jail(["--workspace", join(t.dir, "ws-link")], "true", { JOBS_STATE_DIR: t.state });
    assert.notEqual(r.code, 0);
    assert.match(r.err, /symlink/);
    mkdirSync(join(t.dir, "elsewhere"));
    symlinkSync(join(t.dir, "elsewhere"), join(t.dir, "state-link"));
    r = jail(["--workspace", t.ws, "--state", join(t.dir, "state-link")], "true");
    assert.notEqual(r.code, 0);
    assert.match(r.err, /symlink/);
    r = jail(["--workspace", t.ws, "--state", join(t.ws, "state")], "true");
    assert.notEqual(r.code, 0);
    assert.match(r.err, /inside the workspace/);
    r = jail(["--workspace", t.ws, "--state", join(t.state, "ok"), "--io", join(t.ws, ".job")], "true");
    assert.notEqual(r.code, 0);
    assert.match(r.err, /inside the workspace/);
  } finally {
    t.cleanup();
  }
});

test("read-only mounts land under /opt/job regardless of .video-tools / WORKER.md symlinks in the workspace", { skip: skip ?? false }, () => {
  const t = setup();
  try {
    symlinkSync(join(t.hostHome, ".config"), join(t.ws, ".video-tools"));
    symlinkSync(join(t.hostHome, ".config", "agents-worker.env"), join(t.ws, "WORKER.md"));
    const scripts = join(ROOT, "plugins", "video", "scripts");
    const doc = join(ROOT, "plugins", "video", "worker", "WORKER.md");
    const r = jail(
      ["--workspace", t.ws, "--state", join(t.state, "ws"), "--ro-bind-extra", `${scripts}:/opt/job/video-tools`, "--ro-bind-extra", `${doc}:/opt/job/WORKER.md`],
      'head -1 /opt/job/WORKER.md; ls /opt/job/video-tools | grep -c "\\.py$"; (touch /opt/job/video-tools/x) 2>&1 | grep -c "Read-only"; (echo pwned > /opt/job/WORKER.md) 2>&1 | grep -c "Read-only"',
    );
    assert.equal(r.code, 0, r.err);
    const lines = r.out.trim().split("\n");
    assert.equal(lines[0], "# Video worker instructions");
    assert.ok(Number(lines[1]) >= 8, "scripts visible");
    assert.deepEqual(lines.slice(2), ["1", "1"], "mounts are read-only");
    assert.equal(readFileSync(join(t.hostHome, ".config", "agents-worker.env"), "utf8"), "STRANGER_AGENTS_WORKER_KEY=fg_do_not_leak\n");
    assert.deepEqual(readdirSync(join(t.hostHome, ".config")), ["agents-worker.env"]);
    const bad = jail(["--workspace", t.ws, "--state", join(t.state, "ws"), "--ro-bind-extra", `${scripts}:/work/.video-tools`], "true");
    assert.notEqual(bad.code, 0);
    assert.match(bad.err, /under \/opt\/job/);
  } finally {
    t.cleanup();
  }
});

test("from inside the jail, host loopback is unreachable directly and via every CONNECT spelling", { skip: skip ?? false }, async () => {
  const t = setup();
  const hits: string[] = [];
  const server = net.createServer((s) => { hits.push("hit"); s.end("HELLO\n"); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const targets = ["127.0.0.1", "[::1]", "[::ffff:7f00:1]", "[::ffff:127.0.0.1]", "[0:0:0:0:0:ffff:7f00:1]", "[::7f00:1]",
      "[64:ff9b::7f00:1]", "[2002:7f00:1::]", "localhost", "[::ffff:a9fe:a9fe]"].map((h) => `${h}:${port}`);
    const probe = `
const net = require("net");
const targets = ${JSON.stringify(targets)};
const out = [];
const direct = () => new Promise((r) => { const c = net.connect(${port}, "127.0.0.1"); c.on("connect", () => { out.push("direct open"); c.destroy(); r(); }); c.on("error", (e) => { out.push("direct " + e.code); r(); }); });
const viaProxy = (t) => new Promise((r) => { const c = net.connect(3128, "127.0.0.1", () => c.write("CONNECT " + t + " HTTP/1.1\\r\\nHost: " + t + "\\r\\n\\r\\n")); let b = ""; c.on("data", (d) => { b += d; if (b.includes("\\r\\n")) { out.push(t + " " + b.split("\\r\\n")[0]); c.destroy(); r(); } }); c.on("error", (e) => { out.push(t + " " + e.code); r(); }); });
(async () => { await direct(); for (const t of targets) await viaProxy(t); console.log(JSON.stringify(out)); })();`;
    // Async spawn so this process keeps accepting on the listener (a bypass would show up in hits).
    const r = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      // Allow the listener's port so the refusals below come from the address checks, not the port policy.
      const p = spawn(JAIL, ["--workspace", t.ws, "--state", join(t.state, "ws"), "--", "node", "-e", probe], { env: { ...process.env, JOBS_EGRESS_PORTS: String(port) } });
      let out = "";
      let err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("close", (code) => resolve({ code, out, err }));
    });
    assert.equal(r.code, 0, r.err);
    const out = JSON.parse(r.out.trim().split("\n").pop()!) as string[];
    assert.match(out[0], /^direct (ECONNREFUSED|ENETUNREACH)/, "the jail's loopback is its own");
    for (const line of out.slice(1)) assert.match(line, /HTTP\/1\.1 403/, line);
    assert.equal(out.length, targets.length + 1);
    assert.deepEqual(hits, [], "the host listener was never reached");
  } finally {
    server.close();
    t.cleanup();
  }
});

test("the Claude credential proxy, its socket, and the Claude env exist only with --claude", { skip: skip ?? false }, () => {
  const t = setup();
  try {
    const base = ["--workspace", t.ws, "--state", join(t.state, "ws"), "--io", join(t.state, "io"), "--egress-log", join(t.state, "egress.log")];
    const probe =
      'echo "base=${ANTHROPIC_BASE_URL:-unset} token=${CLAUDE_CODE_OAUTH_TOKEN:-unset}"; ' +
      "[ -S /run/jobs/anthropic.sock ] && echo sock=yes || echo sock=no; " +
      "node -e \"require('net').connect(3129, '127.0.0.1').on('connect', () => { console.log('port=open'); process.exit(0); })" +
      ".on('error', () => { console.log('port=closed'); process.exit(0); })\"";
    // An exec job's own env can't point claude anywhere either.
    const plain = jail([...base, "--env", "ANTHROPIC_BASE_URL=http://example.com", "--env", "CLAUDE_CODE_OAUTH_TOKEN=x"], probe, { JOBS_STATE_DIR: t.state });
    assert.equal(plain.code, 0, plain.err);
    assert.match(plain.out, /base=unset token=unset/);
    assert.match(plain.out, /sock=no/);
    assert.match(plain.out, /port=closed/);
    const claude = jail([...base, "--claude"], probe, { JOBS_STATE_DIR: t.state });
    assert.equal(claude.code, 0, claude.err);
    assert.match(claude.out, /base=http:\/\/127\.0\.0\.1:3129 token=jail-placeholder/);
    assert.match(claude.out, /sock=yes/);
    assert.match(claude.out, /port=open/);
  } finally {
    t.cleanup();
  }
});

test("the job's stdin reaches the jailed command (claude reads its prompt there) and core dumps are off", { skip: skip ?? false }, () => {
  const t = setup();
  try {
    const r = spawnSync(JAIL, ["--workspace", t.ws, "--state", join(t.state, "ws"), "--", "/bin/sh", "-c", "cat; echo; ulimit -c; echo done"], {
      encoding: "utf8", input: "the prompt", timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "the prompt\n0\ndone\n", "stdin passed through; core dumps off");
  } finally {
    t.cleanup();
  }
});

test("disk cap: one oversized file fails, and total growth past the cap kills the jail", { skip: skip ?? false }, () => {
  const t = setup();
  try {
    const base = ["--workspace", t.ws, "--state", join(t.state, "ws"), "--disk", "1M"];
    const big = jail(base, "head -c 3000000 /dev/zero > big.bin; echo rc=$?");
    assert.match(big.out, /rc=153\b/, `SIGXFSZ expected: ${big.out} ${big.err}`);
    assert.ok(statSync(join(t.ws, "big.bin")).size <= 1024 * 1024, "the file stopped at the cap");
    rmSync(join(t.ws, "big.bin"));
    const started = Date.now();
    const many = jail(base, "for i in 1 2 3 4 5 6; do head -c 500000 /dev/zero > f$i.bin; done; sleep 20; echo survived", { JOBS_DISK_CHECK_S: "1" });
    assert.equal(many.code, 75, many.err);
    assert.match(many.err, /disk cap hit/);
    assert.doesNotMatch(many.out, /survived/);
    assert.ok(Date.now() - started < 15_000, "killed by the watchdog, not by the sleep ending");
    const off = jail([...base.slice(0, 4), "--disk", "0"], "head -c 3000000 /dev/zero > big.bin && echo ok");
    assert.equal(off.code, 0, off.err);
    assert.match(off.out, /ok/);
    const bad = jail([...base.slice(0, 4), "--disk", "lots"], "true");
    assert.notEqual(bad.code, 0);
    assert.match(bad.err, /--disk lots/);
  } finally {
    t.cleanup();
  }
});

test("disk cap: watchdog survives chmod 000 directories and still kills the jail with exit 75", { skip: skip ?? false }, () => {
  const t = setup();
  try {
    const base = ["--workspace", t.ws, "--state", join(t.state, "ws"), "--disk", "1M"];
    const started = Date.now();
    const res = jail(
      base,
      "mkdir locked && chmod 000 locked && for i in 1 2 3 4 5 6; do head -c 500000 /dev/zero > f$i.bin; done; sleep 20; echo survived",
      { JOBS_DISK_CHECK_S: "1" },
    );
    assert.equal(res.code, 75, res.err);
    assert.match(res.err, /disk cap hit/);
    assert.doesNotMatch(res.out, /survived/);
    assert.ok(Date.now() - started < 15_000, "killed by the watchdog despite unreadable subdir");
    // A subsequent run against the same workspace with the chmod 000 dir still initializes DISK_BASE cleanly.
    const next = jail(base, "true");
    assert.equal(next.code, 0, next.err);
  } finally {
    try { chmodSync(join(t.ws, "locked"), 0o700); } catch { /* ignore */ }
    t.cleanup();
  }
});

test("from inside the jail, non-web ports and the host's own addresses are refused by the egress proxy", { skip: skip ?? false }, () => {
  const t = setup();
  try {
    const targets = ["1.1.1.1:25", "1.1.1.1:587", "1.1.1.1:22", "8.8.8.8:443"];
    const probe = `
const net = require("net");
const out = [];
const via = (t) => new Promise((r) => { const c = net.connect(3128, "127.0.0.1", () => c.write("CONNECT " + t + " HTTP/1.1\\r\\nHost: " + t + "\\r\\n\\r\\n")); let b = ""; c.on("data", (d) => { b += d; if (b.includes("\\r\\n")) { out.push(b.split("\\r\\n")[0]); c.destroy(); r(); } }); c.on("error", (e) => { out.push(e.code); r(); }); });
(async () => { for (const t of ${JSON.stringify(targets)}) await via(t); console.log(JSON.stringify(out)); })();`;
    const log = join(t.state, "egress.log");
    const r = jail(["--workspace", t.ws, "--state", join(t.state, "ws"), "--egress-log", log], `node -e '${probe.replace(/'/g, "'\\''")}'`, { JOBS_EGRESS_DENY: "8.8.8.8" });
    assert.equal(r.code, 0, r.err);
    const out = JSON.parse(r.out.trim().split("\n").pop()!) as string[];
    assert.equal(out.length, targets.length);
    for (const line of out) assert.match(line, /HTTP\/1\.1 403/, line);
    const logged = readFileSync(log, "utf8");
    assert.match(logged, /port 25 not allowed/);
    assert.match(logged, /8\.8\.8\.8 \(this host\)/);
  } finally {
    t.cleanup();
  }
});
