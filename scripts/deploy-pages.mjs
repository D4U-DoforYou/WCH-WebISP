#!/usr/bin/env node
/**
 * 将构建产物发布到 GitHub Pages（web 分支，站点根目录发布）
 *
 *   node scripts/deploy-pages.mjs [选项]
 *
 * 流程：
 *   1. 构建（vite build → dist/）
 *   2. Pages 兼容性校验（相对路径、资源可达性）
 *   3. 准备暂存目录（补 .nojekyll / 404.html）
 *   4. 提交并推送到 web 分支（保留分支原有 LICENSE）
 *   5. 启用 / 校准 Pages 配置（source = web 分支）
 *   6. 轮询校验线上站点与静态资源
 *
 * 凭据来源（按优先级）：
 *   GITHUB_TOKEN / GH_TOKEN 环境变量 → git credential helper（如 osxkeychain）→ SSH
 *
 * 选项：
 *   --skip-build        跳过构建，直接使用现有 dist/
 *   --branch <name>     目标分支，默认 web
 *   --docs-dir <dir>    发布到分支下的子目录（如 docs），默认发布到分支根目录
 *   --no-404            不生成 404.html
 *   --no-pages-api      不调用 GitHub API 启用 Pages（只推代码）
 *   --dry-run           只构建与校验，不推送
 *   --message <text>    自定义提交信息
 *   --repo <owner/name> 目标仓库，默认 D4U-DoforYou/WCH-WebISP
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const optValue = (name, fallback) => {
  const i = argv.indexOf(name);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
};

const OPT = {
  repo: optValue("--repo", process.env.DEPLOY_REPO || "D4U-DoforYou/WCH-WebISP"),
  branch: optValue("--branch", process.env.DEPLOY_BRANCH || "web"),
  docsDir: optValue("--docs-dir", process.env.DEPLOY_DOCS_DIR || ""),
  skipBuild: hasFlag("--skip-build"),
  no404: hasFlag("--no-404"),
  noPagesApi: hasFlag("--no-pages-api"),
  dryRun: hasFlag("--dry-run"),
  message: optValue("--message", ""),
};

/** 目标分支中需要保留的非站点文件（避免误删仓库根目录的许可证等文件） */
const PRESERVE_FILES = ["LICENSE"];

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

let step = 0;
function heading(text) {
  step += 1;
  console.log(`\n${c.bold(`[${step}/6] ${text}`)}`);
}
function ok(text) {
  console.log(`  ${c.green("✓")} ${text}`);
}
function info(text) {
  console.log(`  ${c.dim("·")} ${text}`);
}
function warn(text) {
  console.log(`  ${c.yellow("!")} ${text}`);
}
function fail(text) {
  console.error(`  ${c.red("✗")} ${text}`);
}

function run(cmd, args, opts = {}) {
  // 需要传入 stdin 时必须用 pipe，否则 input 会被忽略
  const hasInput = opts.input !== undefined;
  const stdio = opts.stdio || (hasInput ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"]);
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    stdio,
    env: { ...process.env, ...(opts.env || {}) },
    cwd: opts.cwd || ROOT,
    input: hasInput ? opts.input : undefined,
  });
  if (res.error) throw res.error;
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/* ------------------------------------------------------------------ */
/* 凭据                                                                */
/* ------------------------------------------------------------------ */

/**
 * 解析 GitHub token：优先环境变量，其次 git credential helper。
 * token 仅用于 GitHub API 与 HTTPS 推送，绝不写入远端 URL 或提交内容。
 */
function resolveToken() {
  const fromEnv = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
  if (fromEnv) return { token: fromEnv, source: "环境变量" };

  const res = run("git", ["credential", "fill"], {
    input: "protocol=https\nhost=github.com\n\n",
    env: { GIT_TERMINAL_PROMPT: "0" },
  });
  if (res.status === 0) {
    const m = res.stdout.match(/^password=(.*)$/m);
    if (m && m[1].trim()) return { token: m[1].trim(), source: "git credential helper" };
  }
  return { token: "", source: "未找到" };
}

const { token: TOKEN, source: TOKEN_SOURCE } = resolveToken();

/**
 * 为 git 构造认证环境：token 走 GIT_ASKPASS，避免出现在进程参数和远端 URL 里。
 */
function authEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!TOKEN) return env;

  const dir = tempDir("deploy-askpass-");
  const script = path.join(dir, "askpass.sh");
  fs.writeFileSync(
    script,
    ["#!/bin/sh", 'case "$1" in', '  *sername*) echo "x-access-token";;', '  *) echo "$DEPLOY_GH_TOKEN";;', "esac", ""].join("\n"),
  );
  fs.chmodSync(script, 0o755);
  env.GIT_ASKPASS = script;
  env.DEPLOY_GH_TOKEN = TOKEN;
  return env;
}

/* ------------------------------------------------------------------ */
/* GitHub API                                                          */
/* ------------------------------------------------------------------ */

async function api(method, apiPath, body) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "wch-webisp-deploy",
  };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  if (body) headers["Content-Type"] = "application/json";

  const res = await fetch(`https://api.github.com${apiPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

/* ------------------------------------------------------------------ */
/* 步骤 1：构建                                                        */
/* ------------------------------------------------------------------ */

function build() {
  heading("构建产物");

  if (OPT.skipBuild) {
    ok("已跳过构建（--skip-build）");
  } else {
    const npmExec = process.env.npm_execpath;
    let res;
    if (npmExec && npmExec.endsWith("npm-cli.js")) {
      res = run(process.execPath, [npmExec, "run", "build"], { stdio: "inherit" });
    } else {
      const npm = process.platform === "win32" ? "npm.cmd" : "npm";
      res = run(npm, ["run", "build"], { stdio: "inherit" });
    }
    if (res.status !== 0) {
      fail("构建失败");
      process.exit(1);
    }
    ok("vite build 完成");
  }

  const dist = path.join(ROOT, "dist");
  if (!fs.existsSync(path.join(dist, "index.html"))) {
    fail("dist/index.html 不存在，构建产物不完整");
    process.exit(1);
  }
  ok(`产物目录 dist/（${fs.readdirSync(dist).join(", ")}）`);
  return dist;
}

/* ------------------------------------------------------------------ */
/* 步骤 2：Pages 兼容性校验                                             */
/* ------------------------------------------------------------------ */

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/**
 * 校验 Pages 要求：
 *  - 站点部署在子路径（/仓库名/），HTML 内不得使用 / 开头的绝对根路径
 *  - 引用的本地资源必须真实存在，避免线上 404
 */
function verifyPages(dist) {
  heading("校验 GitHub Pages 兼容性");

  const htmlFiles = walk(dist).filter((f) => f.endsWith(".html"));
  if (!htmlFiles.length) {
    fail("产物中没有任何 HTML 文件");
    process.exit(1);
  }

  const problems = [];
  const attrRe = /(?:src|href)\s*=\s*["']([^"']+)["']/g;
  let checked = 0;

  for (const file of htmlFiles) {
    const html = fs.readFileSync(file, "utf8");
    const rel = path.relative(dist, file);
    for (const m of html.matchAll(attrRe)) {
      const ref = m[1];
      if (/^(https?:|data:|mailto:|tel:|javascript:|#)/i.test(ref)) continue;
      checked += 1;
      if (ref.startsWith("/")) {
        problems.push(`${rel}: 绝对根路径 "${ref}"，子目录部署下会 404`);
        continue;
      }
      const clean = ref.split(/[?#]/)[0];
      if (!clean) continue;
      const target = path.resolve(dist, clean);
      if (!target.startsWith(dist + path.sep)) {
        problems.push(`${rel}: 引用越出产物目录 "${ref}"`);
      } else if (!fs.existsSync(target)) {
        problems.push(`${rel}: 引用的资源不存在 "${ref}"`);
      }
    }
  }

  if (problems.length) {
    for (const p of problems) fail(p);
    fail(`发现 ${problems.length} 处不兼容 Pages 的引用`);
    process.exit(1);
  }
  ok(`${htmlFiles.length} 个 HTML、${checked} 处资源引用，全部为相对路径且可达`);
  return htmlFiles;
}

/* ------------------------------------------------------------------ */
/* 步骤 3：准备暂存目录                                                */
/* ------------------------------------------------------------------ */

/**
 * 站点根路径：项目页为 /<仓库名>/，用户/组织页（仓库名 = <owner>.github.io）为 /。
 */
function siteRootPath(owner, repo) {
  const name = repo.toLowerCase();
  const ownerName = owner.toLowerCase();
  if (name === `${ownerName}.github.io` || name === `${owner}.github.io`.toLowerCase()) return "/";
  return `/${repo}/`;
}

function prepareStage(dist, repoName) {
  heading("准备发布内容");

  const stage = tempDir("deploy-stage-");
  fs.cpSync(dist, stage, { recursive: true });

  // Pages 标准：关闭 Jekyll 处理，避免 _ 开头的目录/文件被忽略
  fs.writeFileSync(path.join(stage, ".nojekyll"), "");

  // Pages 标准：自定义 404 页
  if (!OPT.no404) {
    const owner = OPT.repo.split("/")[0];
    const root = siteRootPath(owner, repoName);
    const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>404 · WCH WebISP</title>
    <style>
      body { font-family: system-ui, -apple-system, "PingFang SC", sans-serif; display: grid; place-items: center;
             min-height: 100vh; margin: 0; background: #0f172a; color: #e2e8f0; }
      .box { text-align: center; padding: 2rem; }
      h1 { font-size: 3rem; margin: 0 0 .5rem; }
      p { color: #94a3b8; margin: 0 0 1.5rem; }
      a { color: #38bdf8; text-decoration: none; }
    </style>
  </head>
  <body>
    <div class="box">
      <h1>404</h1>
      <p>页面不存在，请返回首页。</p>
      <a href="${root}">← 返回 WCH WebISP</a>
    </div>
  </body>
</html>
`;
    fs.writeFileSync(path.join(stage, "404.html"), html);
  }

  const files = walk(stage).map((f) => path.relative(stage, f));
  ok(`暂存 ${files.length} 个文件${OPT.no404 ? "" : "（含 404.html）"}，已写入 .nojekyll`);
  return stage;
}

/* ------------------------------------------------------------------ */
/* 步骤 4：推送到分支                                                  */
/* ------------------------------------------------------------------ */

function pushBranch(stage) {
  heading(`推送到分支 ${OPT.branch}`);

  const [owner, repo] = OPT.repo.split("/");
  const remote = `https://github.com/${owner}/${repo}.git`;
  const cloneDir = path.join(tempDir("deploy-clone-"), "repo");
  const env = authEnv();

  // 克隆目标分支；分支不存在时回退为新建孤立分支
  let res = run("git", ["clone", "--branch", OPT.branch, "--single-branch", "--depth", "1", remote, cloneDir], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let createdBranch = false;

  if (res.status !== 0) {
    info(`分支 ${OPT.branch} 不存在或克隆失败，改为新建`);
    fs.mkdirSync(cloneDir, { recursive: true });
    res = run("git", ["init", "-q"], { cwd: cloneDir, env });
    run("git", ["remote", "add", "origin", remote], { cwd: cloneDir, env });
    run("git", ["checkout", "--orphan", OPT.branch], { cwd: cloneDir, env });
    createdBranch = true;
  } else {
    ok(`已克隆 ${owner}/${repo} 的 ${OPT.branch} 分支`);
  }

  // 先把分支中需要保留的非站点文件读进内存（清空目录后会丢失）
  const preserved = new Map();
  for (const name of PRESERVE_FILES) {
    const src = path.join(cloneDir, name);
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      preserved.set(name, fs.readFileSync(src));
    }
  }

  // 清空分支内容（保留 .git）
  for (const entry of fs.readdirSync(cloneDir)) {
    if (entry === ".git") continue;
    rmrf(path.join(cloneDir, entry));
  }

  // 站点内容落位；发布到子目录时套一层目录
  const target = OPT.docsDir ? path.join(cloneDir, OPT.docsDir) : cloneDir;
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(stage)) {
    fs.cpSync(path.join(stage, entry), path.join(target, entry), { recursive: true });
  }

  // 还原被保留的文件（始终位于分支根目录）
  for (const [name, buf] of preserved) {
    fs.writeFileSync(path.join(cloneDir, name), buf);
  }

  // 提交者信息兜底
  const who = run("git", ["config", "user.email"], { cwd: cloneDir });
  if (!who.stdout.trim()) {
    run("git", ["config", "user.name", process.env.GIT_AUTHOR_NAME || owner], { cwd: cloneDir, env });
    run("git", ["config", "user.email", process.env.GIT_AUTHOR_EMAIL || `${owner}@users.noreply.github.com`], {
      cwd: cloneDir,
      env,
    });
  }

  run("git", ["add", "-A"], { cwd: cloneDir, env });
  const status = run("git", ["status", "--porcelain"], { cwd: cloneDir, env });

  if (!status.stdout.trim()) {
    ok("远端内容与本次构建一致，无需提交");
    return { pushed: false, url: `https://github.com/${owner}/${repo}/tree/${OPT.branch}` };
  }

  const stamp = new Date().toISOString().replace("T", " ").slice(0, 16);
  const message = OPT.message || `deploy: update site ${stamp}`;

  const commit = run("git", ["commit", "-q", "-m", message], { cwd: cloneDir, env });
  if (commit.status !== 0) {
    fail("提交失败：" + (commit.stderr || commit.stdout).trim());
    process.exit(1);
  }
  ok(`已提交：${message}`);

  if (OPT.dryRun) {
    warn("--dry-run：跳过推送");
    return { pushed: false, url: `https://github.com/${owner}/${repo}/tree/${OPT.branch}` };
  }

  const push = run("git", ["push", "origin", `HEAD:${OPT.branch}`], { cwd: cloneDir, env, stdio: ["ignore", "pipe", "pipe"] });
  if (push.status !== 0) {
    const msg = (push.stderr || push.stdout).trim();
    if (/non-fast-forward|fetch first|stale info/i.test(msg)) {
      fail("推送被拒绝：远端分支有新提交，请重新运行脚本");
    } else if (/Authentication failed|could not read Username|403/i.test(msg)) {
      fail("推送认证失败：请设置 GITHUB_TOKEN 环境变量或配置 git 凭据助手");
    } else {
      fail("推送失败：" + msg);
    }
    process.exit(1);
  }

  ok(`推送成功 → ${owner}/${repo} 的 ${OPT.branch} 分支${createdBranch ? "（新建）" : ""}`);
  if (preserved.length) info(`已保留分支原有文件：${preserved.join(", ")}`);
  return { pushed: true, url: `https://github.com/${owner}/${repo}/tree/${OPT.branch}` };
}

/* ------------------------------------------------------------------ */
/* 步骤 5：启用 Pages                                                  */
/* ------------------------------------------------------------------ */

async function setupPages(repoName) {
  heading("配置 GitHub Pages");

  if (OPT.noPagesApi) {
    warn("--no-pages-api：跳过 API 配置，请手动在仓库 Settings → Pages 选择分支");
    return { htmlUrl: null, ready: false };
  }
  if (!TOKEN) {
    warn(`未找到 GitHub token（${TOKEN_SOURCE}），跳过 API 配置`);
    return { htmlUrl: null, ready: false };
  }

  const [owner] = OPT.repo.split("/");
  const repoPath = `/repos/${owner}/${repoName}`;
  const source = { branch: OPT.branch, path: OPT.docsDir ? `/${OPT.docsDir}` : "/" };

  const current = await api("GET", `${repoPath}/pages`);
  if (current.status === 200) {
    const src = current.json?.source || {};
    if (src.branch === source.branch && (src.path || "/") === source.path) {
      ok(`Pages 已启用：分支 ${src.branch} / 路径 ${src.path || "/"}`);
    } else if (OPT.dryRun) {
      warn(`Pages 配置与预期不一致（当前 ${src.branch}/${src.path || "/"}），--dry-run 不做修改`);
    } else {
      const patched = await api("PATCH", `${repoPath}/pages`, { source });
      if (patched.status === 200) {
        ok(`Pages 配置已更新：分支 ${source.branch} / 路径 ${source.path}`);
      } else {
        warn(`Pages 配置更新失败：${patched.json?.message || patched.status}`);
      }
    }
    return { htmlUrl: current.json?.html_url || null, ready: true };
  }

  if (current.status === 404) {
    if (OPT.dryRun) {
      warn("Pages 尚未启用，--dry-run 不做修改");
      return { htmlUrl: null, ready: false };
    }
    let created = await api("POST", `${repoPath}/pages`, { source });
    if (created.status === 422) {
      // 分支式发布需要 legacy 构建类型
      created = await api("POST", `${repoPath}/pages`, { build_type: "legacy", source });
    }
    if (created.status === 201 || created.status === 200) {
      ok(`已启用 Pages：分支 ${source.branch} / 路径 ${source.path}`);
      return { htmlUrl: created.json?.html_url || null, ready: true };
    }
    fail(`启用 Pages 失败：${created.json?.message || created.status}`);
    return { htmlUrl: null, ready: false };
  }

  warn(`查询 Pages 配置失败（HTTP ${current.status}）：${current.json?.message || ""}`);
  return { htmlUrl: null, ready: false };
}

/* ------------------------------------------------------------------ */
/* 步骤 6：校验线上站点                                                */
/* ------------------------------------------------------------------ */

async function verifyLive(htmlUrl, dist, pagesReady) {
  heading("校验线上站点");

  const [owner, repo] = OPT.repo.split("/");
  const pagesUrl = htmlUrl || `https://${owner.toLowerCase()}.github.io${siteRootPath(owner, repo)}`;
  const base = pagesUrl.replace(/\/$/, "");

  if (!pagesReady) {
    warn(`Pages 未就绪，站点地址为：${base}/`);
    info("在仓库 Settings → Pages 确认发布源为该分支，构建完成后访问");
    return;
  }

  const asset = (() => {
    const html = fs.readFileSync(path.join(dist, "index.html"), "utf8");
    const m = html.match(/src\s*=\s*["']([^"']+\.js)["']/);
    return m ? m[1] : null;
  })();

  let online = false;
  const attempts = 10;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(`${base}/`, { redirect: "follow" });
      if (res.ok) {
        online = true;
        ok(`站点可访问：${base}/（HTTP ${res.status}）`);
        break;
      }
    } catch {
      /* 继续重试 */
    }
    if (i < attempts - 1) {
      info(`等待 GitHub 完成构建…（${i + 1}/${attempts - 1}）`);
      await new Promise((r) => setTimeout(r, 6000));
    }
  }

  if (!online) {
    warn(`站点暂未就绪，请稍后手动访问：${base}/`);
    return;
  }

  if (asset) {
    const res = await fetch(new URL(asset, `${base}/`).toString()).catch(() => null);
    if (res && res.ok) ok(`静态资源可访问：${asset}`);
    else warn(`静态资源未就绪：${asset}`);
  }
}

/* ------------------------------------------------------------------ */

async function main() {
  console.log(c.bold("\nWCH-WebISP → GitHub Pages 部署"));
  console.log(c.dim(`仓库 ${OPT.repo} · 分支 ${OPT.branch} · 发布路径 ${OPT.docsDir || "/"}`));
  console.log(c.dim(`凭据来源：${TOKEN_SOURCE}`));

  const dist = build();
  verifyPages(dist);
  const stage = prepareStage(dist, OPT.repo.split("/")[1]);
  const pushed = pushBranch(stage);
  const pages = await setupPages(OPT.repo.split("/")[1]);
  await verifyLive(pages.htmlUrl, dist, pages.ready);

  console.log(c.green(c.bold("\n完成。")));
  if (pushed.pushed) console.log(`分支：${pushed.url}`);
  if (pages.htmlUrl) console.log(`站点：${pages.htmlUrl}`);
  console.log();
}

main().catch((err) => {
  fail(err?.message || String(err));
  process.exit(1);
});
