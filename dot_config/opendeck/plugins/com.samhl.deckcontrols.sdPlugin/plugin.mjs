// OpenDeck plugin: volume, output device, mic, per-app mixer, Spotify, monitors, system stats.
// Needs Node 22+ (built-in WebSocket), pactl, playerctl, hyprctl. No npm packages.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { connect } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
const MONITOR_SCRIPT = `${HOME}/.config/hypr/scripts/toggle-monitors.fish`;
const STEP = 5; // volume step, percent
const COLS = 8; // apps per mixer page
const STATS_MS = 2000; // how often system stats refresh
const STATS_CMD = ["kitty", "btop"]; // opened by pressing a stats key
const PREFIX = "com.samhl.deckcontrols.";

const run = async (cmd, ...args) =>
  (await promisify(execFile)(cmd, args, { maxBuffer: 1 << 24 })).stdout.trim();
const pactlJson = async (...args) => JSON.parse(await run("pactl", "-f", "json", ...args));

// ---------------------------------------------------------------- state
const state = {
  sinks: [], defaultSink: "", mic: null, apps: [],
  spotify: null, monitorsOff: false, page: 0, stats: null,
};
const keys = new Map(); // context -> { kind, settings, last }

const volumeOf = (o) =>
  Math.max(0, ...Object.values(o.volume ?? {}).map((v) => parseInt(v.value_percent)));
const spotifyApp = () => state.apps.find((a) => /spotify/.test(a.key));
const currentSink = () => state.sinks.find((s) => s.name === state.defaultSink);

// ---------------------------------------------------------------- app names and icons
const dataDirs = [`${HOME}/.local/share`, "/usr/local/share", "/usr/share"];
let desktopIndex = null;
function desktops() {
  if (desktopIndex) return desktopIndex;
  desktopIndex = new Map();
  for (const dir of dataDirs) {
    let files = [];
    try { files = fs.readdirSync(`${dir}/applications`); } catch {}
    for (const f of files.filter((f) => f.endsWith(".desktop"))) {
      try {
        const main = fs.readFileSync(`${dir}/applications/${f}`, "utf8").split(/^\[Desktop Action/m)[0];
        const get = (k) => main.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1].trim();
        const entry = { name: get("Name"), icon: get("Icon") };
        const ids = [f.slice(0, -8), get("StartupWMClass"), get("Name"), path.basename((get("Exec") ?? "").split(" ")[0])];
        for (const id of ids)
          if (id && !desktopIndex.has(id.toLowerCase())) desktopIndex.set(id.toLowerCase(), entry);
      } catch {}
    }
  }
  return desktopIndex;
}

const iconCache = new Map();
function iconData(name) {
  if (!name) return null;
  if (iconCache.has(name)) return iconCache.get(name);
  const candidates = [];
  if (name.startsWith("/")) candidates.push(name);
  for (const d of dataDirs) {
    for (const size of ["128x128", "256x256", "96x96", "64x64", "512x512", "48x48", "32x32"])
      candidates.push(`${d}/icons/hicolor/${size}/apps/${name}.png`);
    candidates.push(`${d}/icons/hicolor/scalable/apps/${name}.svg`, `${d}/pixmaps/${name}.png`, `${d}/pixmaps/${name}.svg`);
  }
  let data = null;
  for (const file of candidates) {
    try {
      const type = file.endsWith(".svg") ? "svg+xml" : "png";
      data = `data:image/${type};base64,${fs.readFileSync(file).toString("base64")}`;
      break;
    } catch {}
  }
  iconCache.set(name, data);
  return data;
}

const GENERIC = /^(chromium|electron|webrtc voiceengine|audio-src|alsa plug-in.*|playback|)$/i;
function identify(props) {
  const appName = props["application.name"] ?? props["node.name"] ?? "";
  let binary = props["application.process.binary"] ?? "";
  if (/^electron\d*$/.test(binary) || !binary) {
    // Electron apps share one binary; the script path tells them apart.
    try {
      const argv = fs.readFileSync(`/proc/${props["application.process.id"]}/cmdline`, "utf8");
      binary = argv.match(/\/(?:lib|opt|share)\/(?!electron)([^/\0]+)\//)?.[1] ?? binary;
    } catch {}
  }
  const generic = GENERIC.test(appName);
  const entry =
    (!generic && desktops().get(appName.toLowerCase())) ||
    desktops().get(binary.toLowerCase()) ||
    desktops().get(binary.toLowerCase().replace(/[-.](bin|stable|launcher)$/, ""));
  const name = (generic ? entry?.name ?? binary : appName) || props["media.name"] || "Unknown";
  return { key: name.toLowerCase(), name: name.replace(/\.exe$/i, ""), icon: iconData(props["application.icon-name"]) ?? iconData(entry?.icon) };
}

// ---------------------------------------------------------------- refreshers
async function refreshAudio() {
  const [sinks, sources, inputs, info] = await Promise.all([
    pactlJson("list", "sinks"), pactlJson("list", "sources"), pactlJson("list", "sink-inputs"), pactlJson("info"),
  ]);
  state.sinks = sinks;
  state.defaultSink = info.default_sink_name;
  state.mic = sources.find((s) => s.name === info.default_source_name && !s.name.endsWith(".monitor")) ?? null;
  // Group streams by app, keeping columns in a steady order while apps come and go.
  const groups = new Map(state.apps.map((a) => [a.key, null]));
  for (const input of inputs) {
    const id = identify(input.properties ?? {});
    const group = groups.get(id.key) ?? { ...id, ids: [], volume: 0, mute: true };
    group.ids.push(input.index);
    group.volume = Math.max(group.volume, volumeOf(input));
    group.mute &&= input.mute;
    groups.set(id.key, group);
  }
  state.apps = [...groups.values()].filter(Boolean);
  state.page = Math.min(state.page, Math.max(0, Math.ceil(state.apps.length / COLS) - 1));
  render();
}

async function refreshSpotify() {
  try {
    const out = await run("playerctl", "-p", "spotify", "metadata", "--format", "{{status}}\t{{shuffle}}\t{{loop}}\t{{title}}\t{{artist}}");
    const [status, shuffle, loop, title, artist] = out.split("\t");
    state.spotify = { playing: status === "Playing", shuffle: shuffle === "true", loop, title, artist };
  } catch {
    // Running but nothing loaded still counts as open.
    try { state.spotify = { playing: (await run("playerctl", "-p", "spotify", "status")) === "Playing", loop: "None" }; }
    catch { state.spotify = null; }
  }
  render();
}

async function refreshMonitors() {
  try { state.monitorsOff = JSON.parse(await run("hyprctl", "monitors", "all", "-j")).some((m) => m.disabled); } catch {}
  render();
}

function debounced(fn, ms) {
  let timer, busy = false, again = false;
  const go = async () => {
    if (busy) { again = true; return; }
    busy = true;
    try { await fn(); } catch (e) { console.error(fn.name, e.message); }
    busy = false;
    if (again) { again = false; schedule(); }
  };
  const schedule = () => { clearTimeout(timer); timer = setTimeout(go, ms); };
  return schedule;
}
const audioSoon = debounced(refreshAudio, 60);
const spotifySoon = debounced(refreshSpotify, 100);
const monitorsSoon = debounced(refreshMonitors, 500);

function follow(cmd, args, onLine, onStart) {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
  child.on("spawn", onStart);
  child.on("error", (e) => console.error(cmd, e.message));
  createInterface({ input: child.stdout }).on("line", onLine);
  child.on("close", () => setTimeout(() => follow(cmd, args, onLine, onStart), 3000));
  process.once("exit", () => child.kill());
}

function followHyprland() {
  const sig = process.env.HYPRLAND_INSTANCE_SIGNATURE;
  if (!sig) return;
  const sock = connect(`${process.env.XDG_RUNTIME_DIR}/hypr/${sig}/.socket2.sock`);
  createInterface({ input: sock }).on("line", (l) => /^(monitor(added|removed)|configreloaded)/.test(l) && monitorsSoon()).on("error", () => {});
  sock.on("error", (e) => console.error("hyprland socket", e.message));
  sock.on("close", () => setTimeout(followHyprland, 5000));
}

// ---------------------------------------------------------------- system stats
const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const DISKS = (() => { try { return fs.readdirSync("/sys/block").filter((d) => /^(nvme|sd|vd|mmcblk)/.test(d)); } catch { return []; } })();
// The graphics card is the GPU with the most memory (this skips the one built into the CPU).
const GPU = (() => {
  let best = null;
  try {
    for (const card of fs.readdirSync("/sys/class/drm").filter((c) => /^card\d+$/.test(c))) {
      const dir = `/sys/class/drm/${card}/device`, vram = Number(read(`${dir}/mem_info_vram_total`));
      if (vram && vram > (best?.vram ?? 0)) best = { dir, vram };
    }
    const hw = fs.readdirSync(`${best.dir}/hwmon`)[0];
    const label = [2, 1].find((n) => read(`${best.dir}/hwmon/${hw}/temp${n}_label`)); // 2 = junction (hotspot), 1 = edge
    best.temp = `${best.dir}/hwmon/${hw}/temp${label}_input`;
  } catch {}
  return best;
})();

const CPU_TEMP = (() => {
  try {
    const hw = fs.readdirSync("/sys/class/hwmon").find((h) => /^(k10temp|coretemp)$/.test(read(`/sys/class/hwmon/${h}/name`).trim()));
    return hw && `/sys/class/hwmon/${hw}/temp1_input`;
  } catch { return null; }
})();

let previous = null;
function sampleStats() {
  const cpu = read("/proc/stat").split("\n")[0].trim().split(/\s+/).slice(1, 9).map(Number);
  const mem = read("/proc/meminfo"), kb = (k) => Number(mem.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1] ?? 0);
  const now = { t: performance.now(), idle: cpu[3] + cpu[4], total: cpu.reduce((a, b) => a + b, 0), rd: 0, wr: 0, rx: 0, tx: 0 };
  for (const l of read("/proc/diskstats").split("\n")) {
    const f = l.trim().split(/\s+/);
    if (DISKS.includes(f[2])) { now.rd += f[5] * 512; now.wr += f[9] * 512; }
  }
  const iface = read("/proc/net/route").split("\n").slice(1).map((l) => l.split("\t"))
    .filter((f) => f[1] === "00000000").sort((a, b) => a[6] - b[6])[0]?.[0];
  const net = read("/proc/net/dev").split("\n").find((l) => l.trim().startsWith(`${iface}:`))?.split(":")[1].trim().split(/\s+/);
  if (net) { now.rx = Number(net[0]); now.tx = Number(net[8]); }
  const p = previous;
  previous = { ...now, iface };
  if (!p || now.total === p.total) return;
  const rate = (k) => Math.max(0, ((now[k] - p[k]) / (now.t - p.t)) * 1000);
  const sameNet = p.iface === iface;
  state.stats = {
    cpu: Math.round(100 * (1 - (now.idle - p.idle) / (now.total - p.total))),
    ram: Math.round(100 * (1 - kb("MemAvailable") / (kb("MemTotal") || 1))),
    ramGB: (kb("MemTotal") - kb("MemAvailable")) / 1048576,
    cpuTemp: CPU_TEMP && Math.round(read(CPU_TEMP) / 1000),
    gpu: GPU && { busy: Number(read(`${GPU.dir}/gpu_busy_percent`)), temp: Math.round(read(GPU.temp) / 1000) },
    rd: rate("rd"), wr: rate("wr"), rx: sameNet ? rate("rx") : 0, tx: sameNet ? rate("tx") : 0, online: !!iface,
  };
  render(); // only keys whose picture changed are sent
}

// Runs only while a stats key is on screen.
let statsTimer = null;
function updateStatsTimer() {
  const wanted = [...keys.values()].some((k) => k.kind === "stats");
  if (wanted && !statsTimer) {
    previous = null;
    sampleStats();
    setTimeout(() => statsTimer && sampleStats(), 400);
    statsTimer = setInterval(sampleStats, STATS_MS);
  } else if (!wanted && statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
}

// ---------------------------------------------------------------- drawing
const C = { fg: "#f2f2f5", dim: "#7b7f8c", red: "#ff5c5c", green: "#1ed760", blue: "#5aa9ff" };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const text = (s, y, size = 22, fill = C.fg, weight = 600) =>
  `<text x="72" y="${y}" font-family="sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="middle">${esc(s)}</text>`;
const line = (d, color = C.fg, w = 7) =>
  `<path d="${d}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
const solid = (d, color = C.fg) => `<path d="${d}" fill="${color}" stroke="${color}" stroke-width="4" stroke-linejoin="round"/>`;
const slash = line("M42 26L102 86", C.red, 8);
const bar = (pct, color, y = 126) =>
  `<rect x="20" y="${y}" width="104" height="7" rx="3.5" fill="#33363f"/><rect x="20" y="${y}" width="${(104 * Math.min(100, pct)) / 100}" height="7" rx="3.5" fill="${color}"/>`;
const svg = (body, bg = "#16181d") =>
  "data:image/svg+xml;base64," + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="144" height="144" viewBox="0 0 144 144"><rect width="144" height="144" fill="${bg}"/>${body}</svg>`).toString("base64");
const BLANK = svg("", "#000000");

const speaker = (c) => solid("M38 46H52L70 30V82L52 66H38Z", c);
const draw = {
  volume({ op }) {
    const sink = currentSink();
    const vol = sink ? volumeOf(sink) : 0, muted = sink?.mute;
    const c = muted ? C.dim : C.fg;
    const label = muted ? "Muted" : `${vol}%`;
    const extra = op === "up" ? line("M86 56H110M98 44V68", c) : op === "down" ? line("M86 56H110", c)
      : muted ? slash : line("M84 44Q92 56 84 68M96 34Q112 56 96 78", c);
    return svg(speaker(c) + extra + text(label, 112, 24, muted ? C.red : C.fg) + bar(muted ? 0 : vol, C.blue), op === "mute" && muted ? "#3a1518" : undefined);
  },
  output() {
    const sink = currentSink();
    const p = sink?.properties ?? {};
    const name = p["device.bus"] === "bluetooth" ? p["device.alias"] ?? sink.description : p["node.nick"] ?? sink?.description ?? "No output";
    const icon = p["device.bus"] === "bluetooth"
      ? line("M40 66V56A32 32 0 0 1 104 56V66") + solid("M36 62H48V84H36ZM96 62H108V84H96Z")
      : line("M46 26H98V84H46Z", C.fg, 6) + `<circle cx="72" cy="62" r="13" fill="none" stroke="${C.fg}" stroke-width="6"/><circle cx="72" cy="38" r="4" fill="${C.fg}"/>`;
    return svg(icon + text("Output", 108, 18, C.dim) + text(clip(name, 12), 131, 20));
  },
  mic() {
    const muted = state.mic?.mute, c = !state.mic ? C.dim : C.fg;
    const icon = `<rect x="59" y="20" width="26" height="44" rx="13" fill="${c}"/>` + line("M46 52A26 26 0 0 0 98 52M72 78V90", c, 6);
    return svg(icon + (muted ? slash : "") + text(!state.mic ? "No mic" : muted ? "Muted" : "Mic on", 122, 24), muted ? "#7a1c22" : undefined);
  },
  monitors() {
    const off = state.monitorsOff, c = off ? C.dim : C.fg;
    return svg(line("M30 28H114V80H30ZM72 80V94M54 94H90", c) + (off ? slash : "") + text(off ? "Screens off" : "Screens on", 124, 20, off ? C.red : C.fg));
  },
  spotify({ op }) {
    if (op === "volume-up" || op === "volume-down") {
      const app = spotifyApp(), k = app && !app.mute ? C.green : C.dim;
      return svg(speaker(k) + line(op === "volume-up" ? "M86 56H110M98 44V68" : "M86 56H110", k)
        + text(!app ? "Spotify" : app.mute ? "Muted" : `${app.volume}%`, 112, 22, app ? C.fg : C.dim) + bar(app && !app.mute ? app.volume : 0, C.green));
    }
    const s = state.spotify, c = s ? C.fg : C.dim, skip = s?.playing ? C.green : c;
    if (op === "previous") return svg(solid("M98 44V100L56 72Z", skip) + line("M46 44V100", skip, 8));
    if (op === "next") return svg(solid("M46 44V100L88 72Z", skip) + line("M98 44V100", skip, 8));
    if (op === "shuffle") {
      const k = s?.shuffle ? C.green : c;
      return svg(line("M34 48H50L88 88H106M34 88H50L60 77M78 59L88 48H106M98 38L108 48L98 58M98 78L108 88L98 98", k, 6) + text("Shuffle", 128, 20, k));
    }
    if (op === "loop") {
      const on = s && s.loop && s.loop !== "None", k = on ? C.green : c;
      return svg(line("M38 64V56Q38 46 48 46H104M94 36L104 46L94 56M106 72V80Q106 90 96 90H40M50 80L40 90L50 100", k, 6) + text(s?.loop === "Track" ? "Repeat 1" : "Repeat", 128, 20, k));
    }
    const icon = s?.playing ? solid("M54 28H64V74H54ZM80 28H90V74H80Z", C.green) : solid("M56 26V76L96 51Z", s ? C.green : C.dim);
    return svg(icon + (s ? text(clip(s.title || "Spotify", 13), 104, 19) + text(clip(s.artist || "", 15), 127, 16, C.dim) : text("Open Spotify", 112, 19, C.dim)));
  },
  stats({ op }) {
    const s = state.stats;
    const cell = (x, anchor, str, y, size, fill) => text(str, y, size, fill).replace('x="72"', `x="${x}"`).replace('"middle"', `"${anchor}"`);
    const row = (label, value, y, color = C.fg) => cell(16, "start", label, y, 21, C.dim) + cell(128, "end", value, y, 27, color);
    const heat = (v, warm, hot, normal) => (v >= hot ? C.red : v >= warm ? "#ffb454" : normal);
    const speed = (b) => { const m = b / 1e6; return m < 0.1 ? "0" : m < 10 ? m.toFixed(1) : String(Math.round(m)); };
    const head = (title) => text(title, 28, 19, C.dim);
    if (op === "cpu") return svg(row("CPU", s ? `${s.cpu}%` : "–", 46) + bar(s?.cpu ?? 0, heat(s?.cpu, 70, 90, C.blue), 57)
      + row("Temp", s?.cpuTemp ? `${s.cpuTemp}°` : "–", 108, heat(s?.cpuTemp, 85, 95, C.fg)) + bar(s?.cpuTemp ?? 0, heat(s?.cpuTemp, 85, 95, C.blue), 119));
    if (op === "ram") return svg(row("RAM", s ? `${s.ram}%` : "–", 46) + bar(s?.ram ?? 0, heat(s?.ram, 75, 90, C.blue), 57)
      + row("GB", s ? s.ramGB.toFixed(1) : "–", 108));
    if (op === "gpu") return svg(row("GPU", s?.gpu ? `${s.gpu.busy}%` : "–", 46) + bar(s?.gpu?.busy ?? 0, C.blue, 57)
      + row("Temp", s?.gpu ? `${s.gpu.temp}°` : "–", 108, heat(s?.gpu?.temp, 90, 105, C.fg)) + bar(s?.gpu ? (s.gpu.temp / 110) * 100 : 0, heat(s?.gpu?.temp, 90, 105, C.blue), 119));
    if (op === "disk") return svg(head("Disk MB/s") + row("Read", s ? speed(s.rd) : "–", 74) + row("Write", s ? speed(s.wr) : "–", 116));
    return svg(head(s && !s.online ? "Offline" : "Net MB/s") + row("↓", s ? speed(s.rx) : "–", 74) + row("↑", s ? speed(s.tx) : "–", 116));
  },
  mixer({ role, col = 0 }) {
    const pages = Math.max(1, Math.ceil(state.apps.length / COLS));
    if (role === "prev") return state.page > 0 ? svg(line("M84 40L52 72L84 104") + text(`${state.page + 1}/${pages}`, 134, 18, C.dim)) : BLANK;
    if (role === "next") return state.page < pages - 1 ? svg(line("M60 40L92 72L60 104") + text(`${state.page + 1}/${pages}`, 134, 18, C.dim)) : BLANK;
    const app = state.apps[state.page * COLS + col];
    if (!app) return role === "app" && col === 0 && !state.apps.length ? svg(text("No apps", 66, 22, C.dim) + text("playing", 92, 22, C.dim)) : BLANK;
    const c = app.mute ? C.dim : C.fg;
    if (role === "up") return svg(line("M72 40V88M48 64H96", c, 9) + text(clip(app.name, 13), 128, 17, C.dim));
    if (role === "down") return svg(line("M48 64H96", c, 9) + text(clip(app.name, 13), 128, 17, C.dim));
    const icon = app.icon
      ? `<image x="42" y="10" width="60" height="60" opacity="${app.mute ? 0.35 : 1}" href="${app.icon}" xlink:href="${app.icon}"/>`
      : `<circle cx="72" cy="40" r="28" fill="#3b4252"/>` + text(app.name[0].toUpperCase(), 51, 32, c);
    return svg(icon + (app.mute ? line("M48 14L96 66", C.red, 8) : "") + text(clip(app.name, 13), 92, 18) + text(app.mute ? "Muted" : `${app.volume}%`, 116, 21, app.mute ? C.red : C.fg) + bar(app.mute ? 0 : app.volume, C.blue, 128), app.mute ? "#3a1518" : undefined);
  },
};

function render() {
  for (const [context, key] of keys) {
    const image = draw[key.kind]?.(key.settings);
    if (!image || image === key.last) continue;
    key.last = image;
    send({ event: "setImage", context, payload: { image } });
  }
}

// OpenDeck drops images that arrive while its window is still switching pages,
// so everything is sent again once the page has settled.
let redraws = [];
function redrawLater() {
  redraws.forEach(clearTimeout);
  redraws = [150, 700].map((ms) => setTimeout(() => {
    for (const key of keys.values()) key.last = null;
    render();
  }, ms));
}

// Used when a key is added by hand in OpenDeck without settings.
const DEFAULTS = { stats: { op: "cpu" }, volume: { op: "mute" }, spotify: { op: "play-pause" }, mixer: { role: "app" } };

// ---------------------------------------------------------------- presses
const stepped = (vol, dir) => Math.max(0, Math.min(100, vol + dir * STEP));
const press = {
  async volume({ op }) {
    const sink = currentSink();
    if (!sink) return;
    if (op === "mute") return run("pactl", "set-sink-mute", sink.name, "toggle");
    await run("pactl", "set-sink-volume", sink.name, `${stepped(volumeOf(sink), op === "up" ? 1 : -1)}%`);
    await refreshAudio();
  },
  async output() {
    const usable = state.sinks.filter((s) => !s.ports?.length || s.ports.some((p) => p.availability !== "not available"));
    if (!usable.length) return;
    const next = usable[(usable.findIndex((s) => s.name === state.defaultSink) + 1) % usable.length];
    await run("pactl", "set-default-sink", next.name);
    for (const app of state.apps) for (const id of app.ids) await run("pactl", "move-sink-input", String(id), next.name).catch(() => {});
  },
  async mic() { if (state.mic) await run("pactl", "set-source-mute", state.mic.name, "toggle"); },
  async monitors() { await run(MONITOR_SCRIPT); monitorsSoon(); },
  async spotify({ op }) {
    if (op === "volume-up" || op === "volume-down") {
      const app = spotifyApp(); // only there while Spotify has an audio stream
      if (!app) return;
      for (const id of app.ids) await run("pactl", "set-sink-input-volume", String(id), `${stepped(app.volume, op === "volume-up" ? 1 : -1)}%`);
      return refreshAudio();
    }
    if (!state.spotify) {
      if (op === "play-pause") spawn("spotify-launcher", { detached: true, stdio: "ignore" }).on("error", (e) => console.error(e.message)).unref();
      return;
    }
    const p = ["-p", "spotify"];
    if (op === "shuffle") await run("playerctl", ...p, "shuffle", "Toggle");
    else if (op === "loop") await run("playerctl", ...p, "loop", { None: "Playlist", Playlist: "Track" }[state.spotify.loop] ?? "None");
    else await run("playerctl", ...p, op);
    spotifySoon();
  },
  async stats() {
    spawn(STATS_CMD[0], STATS_CMD.slice(1), { detached: true, stdio: "ignore", cwd: HOME }).on("error", (e) => console.error(e.message)).unref();
  },
  async mixer({ role, col = 0 }) {
    if (role === "prev" || role === "next") {
      const pages = Math.max(1, Math.ceil(state.apps.length / COLS));
      state.page = Math.max(0, Math.min(pages - 1, state.page + (role === "next" ? 1 : -1)));
      return render();
    }
    const app = state.apps[state.page * COLS + col];
    if (!app) return;
    for (const id of app.ids)
      if (role === "app") await run("pactl", "set-sink-input-mute", String(id), app.mute ? "0" : "1");
      else await run("pactl", "set-sink-input-volume", String(id), `${stepped(app.volume, role === "up" ? 1 : -1)}%`);
    await refreshAudio();
  },
};
const repeats = (k) => (k.kind === "spotify" && /^volume-/.test(k.settings.op)) || (k.kind === "volume" && k.settings.op !== "mute") || (k.kind === "mixer" && ["up", "down"].includes(k.settings.role));

async function keyDown(context) {
  const key = keys.get(context);
  if (!key) return;
  const token = (key.held = {});
  const fire = () => press[key.kind](key.settings).catch((e) => {
    console.error(key.kind, e.message);
    send({ event: "showAlert", context });
  });
  await fire();
  if (!repeats(key)) return;
  await new Promise((r) => setTimeout(r, 350));
  // Capped so a missed key-up can never leave the volume running away.
  for (let i = 0; i < 20 && key.held === token && keys.get(context) === key; i++) {
    await fire();
    await new Promise((r) => setTimeout(r, 90));
  }
}

// ---------------------------------------------------------------- OpenDeck connection
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const ws = new WebSocket(`ws://127.0.0.1:${arg("-port")}`);
const send = (m) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
ws.onopen = () => {
  send({ event: arg("-registerEvent"), uuid: arg("-pluginUUID") });
  follow("pactl", ["subscribe"], (l) => /sink|source|server|card/.test(l) && audioSoon(), audioSoon);
  follow("playerctl", ["-p", "spotify", "--follow", "metadata", "--format", "{{status}}{{shuffle}}{{loop}}{{title}}"], spotifySoon, spotifySoon);
  followHyprland();
  monitorsSoon();
};
ws.onclose = () => process.exit(0);
// Exit cleanly so the pactl/playerctl helpers are stopped too.
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => process.exit(0));
ws.onerror = () => process.exit(1);
ws.onmessage = ({ data }) => {
  const m = JSON.parse(data);
  if (m.event === "willAppear" || m.event === "didReceiveSettings") {
    const kind = m.action.slice(PREFIX.length);
    keys.set(m.context, { kind, settings: { ...DEFAULTS[kind], ...m.payload.settings } });
    updateStatsTimer();
    render();
    redrawLater();
  } else if (m.event === "willDisappear") { keys.delete(m.context); updateStatsTimer(); }
  else if (m.event === "keyDown") keyDown(m.context);
  else if (m.event === "keyUp" && keys.has(m.context)) keys.get(m.context).held = null;
};
