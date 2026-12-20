#!/usr/bin/env node
// Captures OpenCode's real harness request from the locally installed CLI.
//
// The free-tier gate fingerprints the system prompt and tool manifest, and both
// change between OpenCode releases. Instead of hand-maintaining snapshots, this
// runs the installed `opencode` binary against a loopback mock upstream with an
// isolated HOME/config, records the first agent-shaped request, and returns its
// system prompt + tools. `zen-proxy` also imports this module to refresh its
// cached artifacts automatically when the local OpenCode version changes.
//
// Usage:
//   node scripts/capture-opencode.mjs [--out <dir>] [--model <id>]
//
// Writes agent-preamble.txt, agent-tools.json and agent-capture.json.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { execFile, execFileSync, spawn } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "..")
export const PREAMBLE_MARKER = "You are an AI agent running in OpenCode"

export function parseOpencodeVersion(text) {
  const m = String(text ?? "").match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/)
  return m ? m[1] : ""
}

export function findOpencodeBinary(env = process.env) {
  const explicit = env.ZEN_OPENCODE_BIN ?? env.OPENCODE_BIN
  if (explicit) {
    // An explicit path/command wins; a non-existent override means "no local
    // opencode" (useful for tests and for opting out of local detection).
    if (path.isAbsolute(explicit) || explicit.includes(path.sep)) {
      try {
        fs.accessSync(explicit, fs.constants.X_OK)
        return explicit
      } catch {
        return null
      }
    }
    return explicit
  }
  const names = process.platform === "win32" ? ["opencode.exe", "opencode.cmd", "opencode"] : ["opencode"]
  const dirs = String(env.PATH ?? "").split(path.delimiter).filter(Boolean)
  dirs.push(path.join(os.homedir(), ".opencode", "bin"), path.join(os.homedir(), ".local", "bin"))
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        return candidate
      } catch {}
    }
  }
  return null
}

export function readOpencodeVersionSync(bin, env = process.env) {
  if (!bin) return ""
  try {
    const out = execFileSync(bin, ["--version"], {
      env,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(bin),
    })
    return parseOpencodeVersion(out)
  } catch {
    return ""
  }
}

export function readOpencodeVersion(bin, env = process.env) {
  if (!bin) return Promise.resolve("")
  return new Promise((resolve) => {
    execFile(
      bin,
      ["--version"],
      {
        env,
        encoding: "utf8",
        timeout: 3000,
        windowsHide: true,
        shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(bin),
      },
      (err, stdout) => resolve(err ? "" : parseOpencodeVersion(stdout)),
    )
  })
}

function sseChat(res, model) {
  if (res.writableEnded) return
  const created = Math.floor(Date.now() / 1000)
  const id = "chatcmpl-capture"
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
  send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })
  send({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })
  res.write("data: [DONE]\n\n")
  res.end()
}

function sseResponses(res, model) {
  if (res.writableEnded) return
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const response = {
    id: "resp_capture",
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model,
    output: [],
    usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
  }
  res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`)
  res.end()
}

function installMock(req, res, state, body, done) {
  const model = typeof body?.model === "string" ? body.model : ""
  const sysText =
    (Array.isArray(body?.messages) ? body.messages.find((m) => m?.role === "system")?.content : undefined) ??
    (typeof body?.instructions === "string" ? body.instructions : "")
  const tools = Array.isArray(body?.tools) ? body.tools : []
  if (!state.result && typeof sysText === "string" && sysText.startsWith(PREAMBLE_MARKER) && tools.length > 0) {
    state.result = { preamble: sysText, tools }
    // End the run once we have the real request.
    done?.()
  }
  if (req.url?.includes("/responses")) sseResponses(res, model)
  else sseChat(res, model)
}

function startMockServer() {
  const state = { result: null }
  let onCapture = null
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.includes("/chat/completions") && !req.url?.includes("/responses")) {
        res.writeHead(404, { "content-type": "application/json" })
        return res.end("{}")
      }
      let body = null
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      } catch {}
      if (body) installMock(req, res, state, body, onCapture)
      else {
        res.writeHead(400, { "content-type": "application/json" })
        res.end("{}")
      }
    })
  })
  return {
    state,
    set onCapture(fn) { onCapture = fn },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject)
        server.listen(0, "127.0.0.1", () => resolve(server.address().port))
      })
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve(undefined)))
    },
  }
}

export async function captureOpencodeArtifacts({
  bin = findOpencodeBinary(),
  version = "",
  model = "big-pickle",
  timeoutMs = 30_000,
  env = process.env,
} = {}) {
  bin = bin || findOpencodeBinary(env)
  if (!bin) throw new Error("opencode binary not found")
  const resolvedVersion = version || (await readOpencodeVersion(bin, env))
  if (!resolvedVersion) throw new Error(`could not read opencode version from ${bin}`)
  if (!model) throw new Error("no model to capture with")

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zen-proxy-opencode-"))
  const dirs = {
    home: path.join(tmp, "home"),
    config: path.join(tmp, "config"),
    data: path.join(tmp, "data"),
    state: path.join(tmp, "state"),
    cache: path.join(tmp, "cache"),
    proj: path.join(tmp, "proj"),
  }
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true })

  const mock = startMockServer()
  let child = null
  let stderr = ""
  try {
    const port = await mock.listen()
    const config = {
      model: `opencode/${model}`,
      update: "disable",
      providers: {
        opencode: {
          settings: { baseURL: `http://127.0.0.1:${port}/inference/openai/v1` },
        },
      },
    }
    fs.writeFileSync(path.join(dirs.config, "opencode.json"), JSON.stringify(config, null, 2))

    const childEnv = {
      ...env,
      HOME: dirs.home,
      XDG_DATA_HOME: dirs.data,
      XDG_STATE_HOME: dirs.state,
      XDG_CACHE_HOME: dirs.cache,
      OPENCODE_CONFIG_DIR: dirs.config,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_FILEWATCHER: "1",
      OPENCODE_DISABLE_FFF: "1",
      NO_COLOR: "1",
      TERM: "dumb",
    }
    // Never hand the local OpenCode's credentials to the capture child.
    for (const key of ["OPENCODE_API_KEY", "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD", "ZEN_KEY", "PROXY_KEY"]) delete childEnv[key]

    const args = ["run", "--standalone", "-m", `opencode/${model}`, "hello"]
    child = spawn(bin, args, {
      cwd: dirs.proj,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(bin),
    })
    child.stdout?.on("data", () => {})
    child.stderr?.on("data", (d) => {
      if (stderr.length < 4000) stderr += d
    })

    await new Promise((resolve, reject) => {
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      const timer = setTimeout(
        () => finish(reject, new Error(`opencode capture timed out after ${timeoutMs}ms${stderr ? ` — ${stderr.trim().slice(0, 500)}` : ""}`)),
        timeoutMs,
      )
      mock.onCapture = () => finish(resolve)
      child.once("error", (err) => finish(reject, err))
      child.once("exit", (code) => {
        if (!mock.state.result) finish(reject, new Error(`opencode exited (${code}) before sending an agent request${stderr ? ` — ${stderr.trim().slice(0, 500)}` : ""}`))
        else finish(resolve)
      })
    })

    const result = mock.state.result
    if (!result) throw new Error("opencode sent no agent-shaped request")
    return {
      version: resolvedVersion,
      preamble: result.preamble,
      tools: result.tools,
    }
  } finally {
    mock.onCapture = null
    try { await mock.close() } catch {}
    if (child && child.exitCode === null) {
      try { child.kill("SIGTERM") } catch {}
      await new Promise((r) => setTimeout(r, 250))
      if (child.exitCode === null) {
        try { child.kill("SIGKILL") } catch {}
      }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
}

async function main() {
  const args = process.argv.slice(2)
  let outDir = REPO_ROOT
  let model = process.env.OPENCODE_CAPTURE_MODEL || "big-pickle"
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out") outDir = path.resolve(args[++i] ?? "")
    else if (args[i] === "--model") model = args[++i] ?? ""
    else if (args[i] === "--help" || args[i] === "-h") {
      console.log("usage: node scripts/capture-opencode.mjs [--out <dir>] [--model <id>]")
      return
    } else {
      console.error(`unknown argument: ${args[i]}`)
      process.exitCode = 2
      return
    }
  }
  const bin = findOpencodeBinary()
  if (!bin) throw new Error("opencode binary not found (set OPENCODE_BIN or install opencode)")
  console.log(`capturing harness from ${bin} …`)
  const captured = await captureOpencodeArtifacts({ bin, model })
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, "agent-preamble.txt"), captured.preamble)
  fs.writeFileSync(path.join(outDir, "agent-tools.json"), JSON.stringify(captured.tools, null, 2) + "\n")
  fs.writeFileSync(
    path.join(outDir, "agent-capture.json"),
    JSON.stringify({ version: captured.version, capturedAt: new Date().toISOString() }, null, 2) + "\n",
  )
  console.log(
    `opencode v${captured.version}: ${captured.tools.length} tools, ${captured.preamble.length} chars → ${outDir}`,
  )
}

const isCli = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isCli) {
  main().catch((err) => {
    console.error(`capture-opencode: ${err?.message ?? err}`)
    process.exit(1)
  })
}
