import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const HUB_DIR = resolve(import.meta.dirname, "..");
const TENGEN_BIN =
  process.env.TENGEN_BIN ||
  resolve(HUB_DIR, "..", "engine", "target", "release", "tengen");
const WORKTREE_BIN = "/path/to/engine";
import { existsSync } from "node:fs";
const BIN = existsSync(TENGEN_BIN) ? TENGEN_BIN : WORKTREE_BIN;

const PORT = 18787;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PASSWORD = "e2e-strong-password-123";

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const proc = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
    let out = "";
    let err = "";
    proc.stdout.on("data", (d) => (out += d.toString()));
    proc.stderr.on("data", (d) => (err += d.toString()));
    proc.on("close", (code) => {
      if (code === 0) resolvePromise({ code, out, err });
      else reject(new Error(`${cmd} ${args.join(" ")} exited ${code}\nSTDOUT:\n${out}\nSTDERR:\n${err}`));
    });
  });
}

async function jsonReq(path, { method, body, cookie, headers } = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: {
      origin: BASE_URL,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(cookie ? { cookie } : {}),
      ...(headers ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, headers: res.headers, data };
}

async function signupAndLogin(email, name) {
  const s = await jsonReq("/api/auth/sign-up/email", {
    body: { email, password: PASSWORD, name },
  });
  assert.equal(s.status, 200, `Signup ${email} failed: ${JSON.stringify(s.data)}`);
  const l = await jsonReq("/api/auth/sign-in/email", {
    body: { email, password: PASSWORD },
  });
  assert.equal(l.status, 200, `Login ${email} failed: ${JSON.stringify(l.data)}`);
  const cookie = l.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const me = await jsonReq("/api/v1/me", { cookie });
  assert.equal(me.status, 200);
  return { cookie, user: me.data.user };
}

async function waitForServerReady(timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      // 首个请求特意打静态首页：曾有缺陷让这种情况下同一 isolate 的登录态接口全部 500
      const res = await fetch(`${BASE_URL}/`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for wrangler dev at ${BASE_URL}`);
}

async function main() {
  assert.ok(existsSync(BIN), `Missing compiled tengen binary at ${BIN}`);
  const persistDir = mkdtempSync(join(tmpdir(), "tengen-hub-e2e-"));
  const workerCfgAdmin = join(persistDir, "admin-worker.json");
  const workerCfgBob = join(persistDir, "bob-worker.json");

  console.log(`[e2e] Using binary=${BIN} persist=${persistDir}`);
  const migrations = readdirSync(join(HUB_DIR, "migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of migrations) {
    await runCmd(
      "npx",
      [
        "wrangler",
        "d1",
        "execute",
        "tengen-hub",
        "--local",
        "--persist-to",
        persistDir,
        "--yes",
        "--file",
        `migrations/${file}`,
      ],
      { cwd: HUB_DIR },
    );
  }
  console.log(`[e2e] Applied migrations: ${migrations.join(", ")}`);

  const server = spawn(
    "npx",
    [
      "wrangler",
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(PORT),
      "--local-upstream",
      `127.0.0.1:${PORT}`,
      "--persist-to",
      persistDir,
      "--var",
      "BETTER_AUTH_SECRET:e2e-local-secret-at-least-thirty-two-chars-long",
      "--var",
      `BETTER_AUTH_URL:${BASE_URL}`,
      "--var",
      "ADMIN_EMAIL:admin@tengen.local",
      "--var",
      "BOOTSTRAP_FIRST_USER_ADMIN:true",
      "--var",
      "REQUIRE_EMAIL_VERIFICATION:false",
    ],
    { cwd: HUB_DIR, stdio: ["ignore", "pipe", "pipe"] },
  );

  let serverLogs = "";
  server.stdout.on("data", (d) => (serverLogs += d.toString()));
  server.stderr.on("data", (d) => (serverLogs += d.toString()));

  try {
    await waitForServerReady();
    console.log("[e2e] wrangler dev healthy");
    // OAuth 回调和邮件验证是浏览器导航，必须进 Worker 而不是被静态资源层当成页面返回
    const callback = await jsonReq("/api/auth/callback/github?error=denied", {
      headers: { "sec-fetch-mode": "navigate", accept: "text/html" },
    });
    assert.ok(
      !String(callback.data).includes('id="view"') && !String(callback.data).includes('id="root"'),
      "Navigation to /api/auth/* was served the SPA page",
    );
    const page = await jsonReq("/runs/anything", { headers: { "sec-fetch-mode": "navigate" } });
    assert.equal(page.status, 200);
    assert.match(String(page.data), /<!doctype html>/i);
    const anonymous = await jsonReq("/api/v1/me");
    assert.equal(anonymous.status, 401, `/api/v1/me after a static first hit: ${JSON.stringify(anonymous.data)}`);

    const admin = await signupAndLogin("admin@tengen.local", "AdminMaster");
    assert.equal(admin.user.role, "admin");
    assert.equal(admin.user.can_learn, true);

    const bob = await signupAndLogin("bob@tengen.local", "BobGPU");
    assert.equal(bob.user.approval_status, "pending");

    const approveBob = await jsonReq(`/api/v1/admin/users/${bob.user.id}/approve`, {
      cookie: admin.cookie,
      body: { approval_status: "approved", can_learn: false, can_evaluate: true },
    });
    assert.equal(approveBob.status, 200);

    const adminKeyRes = await jsonReq("/api/v1/account/keys", {
      cookie: admin.cookie,
      body: { name: "admin-learner" },
    });
    assert.equal(adminKeyRes.status, 201);
    const adminKey = adminKeyRes.data.key;

    const bobKeyRes = await jsonReq("/api/v1/account/keys", {
      cookie: bob.cookie,
      body: { name: "bob-actor-eval" },
    });
    assert.equal(bobKeyRes.status, 201);
    const bobKey = bobKeyRes.data.key;

    const createRun = await jsonReq("/api/v1/admin/runs", {
      cookie: admin.cookie,
      body: {
        title: "Go9 E2E Rust Smoke",
        game: "go9",
        arm: "mini",
        target_rounds: 2,
        samples_per_round: 512,
        reuse: 4,
        milestone_interval: 2,
      },
    });
    assert.equal(createRun.status, 201);
    const runId = createRun.data.run.id;

    // 1. Register both CLI configs against real Hub
    await runCmd(BIN, [
      "--config", workerCfgAdmin,
      "login", "--hub", BASE_URL, "--token", adminKey, "--name", "e2e-learner", "--roles", "learner",
    ]);
    await runCmd(BIN, [
      "--config", workerCfgBob,
      "login", "--hub", BASE_URL, "--token", bobKey, "--name", "e2e-actor", "--roles", "actor,evaluator",
    ]);

    // Ensure Bob CLI is rejected if requesting forbidden learner role
    let rejected = false;
    try {
      await runCmd(BIN, [
        "--config", workerCfgBob,
        "join", "--roles", "learner", "--driver", "rust-rollout", "--once",
      ]);
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, "Bob CLI requesting learner role must fail");

    // 2. Round 0 -> 1 bootstrap on real Rust Learner
    await runCmd(BIN, [
      "--config", workerCfgAdmin,
      "join", "--roles", "learner", "--run", runId, "--games", "go9", "--driver", "rust-rollout", "--once",
    ]);

    // A shard finishes whole games, so the number needed for this round can vary.
    let rows = 0, shardCount = 0;
    while (rows < 128 && shardCount < 128) {
      await runCmd(BIN, [
        "--config", workerCfgBob,
        "join", "--roles", "actor", "--run", runId, "--games", "go9", "--driver", "rust-rollout", "--once",
      ]);
      const result = await runCmd("npx", ["wrangler","d1","execute","tengen-hub","--local","--persist-to",persistDir,
        "--json","--command",`SELECT COUNT(*) AS shards, COALESCE(SUM(rows_count),0) AS rows FROM selfplay_shards WHERE run_id='${runId}' AND status='pending'`], { cwd:HUB_DIR });
      const progress = JSON.parse(result.out)[0].results[0];
      assert.ok(progress.shards > shardCount, "actor did not submit a shard");
      shardCount = progress.shards;
      rows = progress.rows;
    }
    assert.ok(rows >= 128, "actor did not supply enough root positions");

    const beforeLearning = await jsonReq("/api/v1/dashboard/overview");
    assert.equal(beforeLearning.data.leaderboard.find((u) => u.user_id === bob.user.id).evals_contributed, 0);

    // 4. Round 1 -> 2 on Rust Learner (creates milestone=2)
    await runCmd(BIN, [
      "--config", workerCfgAdmin,
      "join", "--roles", "learner", "--run", runId, "--games", "go9", "--driver", "rust-rollout", "--once",
    ]);

    // 5. Milestone 2 evaluation on contributor Rust Evaluator
    await runCmd(BIN, [
      "--config", workerCfgBob,
      "join", "--roles", "evaluator", "--run", runId, "--games", "go9", "--driver", "rust-rollout", "--once",
    ]);

    const runDetail = await jsonReq(`/api/v1/runs/${runId}`);
    assert.equal(runDetail.status, 200);
    assert.equal(runDetail.data.run.current_round, 2);
    assert.equal(runDetail.data.run.status, "completed");
    assert.equal(runDetail.data.metrics.length, 2);
    assert.equal(runDetail.data.evals.length, 1);
    assert.equal(runDetail.data.evals[0].status, "completed");
    assert.equal(runDetail.data.run.epoch, 0);
    assert.equal(runDetail.data.run.latest_resume_round, 2);
    assert.match(runDetail.data.run.latest_resume_sha256, /^[0-9a-f]{64}$/);
    assert.equal(runDetail.data.evals[0].checkpoint_key, runDetail.data.run.latest_actor_model_key);
    assert.ok(runDetail.data.evals[0].games_played > 0);
    assert.equal(runDetail.data.recent_shards.filter((s) => s.status === "consumed").length, Math.min(40, shardCount));

    const overview = await jsonReq("/api/v1/dashboard/overview");
    assert.equal(overview.status, 200);
    const bobBoard = overview.data.leaderboard.find((u) => u.display_name === "BobGPU");
    assert.ok(bobBoard, "BobGPU must appear on leaderboard");
    assert.ok(bobBoard.evals_contributed >= 256);
    assert.ok(bobBoard.eval_matches_contributed >= 8);
    assert.equal(bobBoard.eval_matches_contributed, runDetail.data.evals[0].games_played);

    console.log(
      `[e2e] PASS: run=${runId} rounds=${runDetail.data.run.current_round}/2 ` +
      `eval_win_rate=${runDetail.data.evals[0].win_rate} bob_evals=${bobBoard.evals_contributed}`,
    );
  } catch (err) {
    console.error("[e2e] Server logs:\n" + serverLogs);
    throw err;
  } finally {
    server.kill("SIGTERM");
    rmSync(persistDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
