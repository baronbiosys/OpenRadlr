/**
 * Xert Live Data (protocol version 1, relay path): the rider's Xert mobile app is the power source. Samples arrive as
 * client events on the rider's presence channel on Xert's websocket server (Pusher protocol, Reverb), and this
 * trainer sends the road's gradient back to the Xert app, which sets it on the rider's smart trainer (live:control).
 *
 * It implements the same interface as the other power sources (ble/devices.js): on("data"), setGrade, setTargetPower,
 * disconnect, label. The direct WebRTC path is not built yet: everything goes over the relay.
 */

import { Emitter } from "../util/emitter.js";

/** No sample for this long: the link is lost (the "waiting" state). */
export const STALE_MS = 5_000;
/** The latest trainer command is repeated this often; the Xert app releases the trainer after 15 s of silence. */
export const KEEPALIVE_MS = 5_000;
/** At most two gradient changes a second. */
export const MIN_COMMAND_MS = 500;
/** Refusals that end control until the rider or this app does something new. */
const FINAL_REASONS = ["rider", "not_allowed", "no_trainer", "xert_workout"];

const randomId = () => Math.random().toString(36).slice(2, 8);

export class XertLiveTrainer extends Emitter {
  kind = "xert";
  label = "Xert app"; // i18n-ok: replaced by the caller's translated label
  connected = false;
  /** connecting, waiting (no sample in the last 5 s), relay, or closed */
  state = "connecting";
  /** The last trainer status from the Xert app (client-trainer), or null. */
  trainer = null;
  /** Counters for the HUD and the console. */
  stats = { samples: 0, late: 0, untrusted: 0 };

  #xert;
  #WebSocket;
  #now;
  #settings = null;
  #ws = null;
  #socketId = null;
  #peer = randomId();
  #lastSeq = new Map();
  #controlSeq = 0;
  #command = null;
  #lastCommandAt = -Infinity;
  #pendingGrade = null;
  #pendingTimer = null;
  #keepalive = null;
  #watchdog = null;
  #reconnectTimer = null;
  #attempt = 0;
  #lastSampleAt = 0;
  #stopped = false;

  /** @param {{xert: import("./xert.js").XertClient, WebSocket?: typeof WebSocket, now?: () => number}} deps */
  constructor({ xert, WebSocket: WebSocketImpl = globalThis.WebSocket, now = () => Date.now() }) {
    super();
    this.#xert = xert;
    this.#WebSocket = WebSocketImpl;
    this.#now = now;
  }

  /** Reads the settings and opens the websocket. Throws when Live Data is off or the token lacks live:read. */
  async connect() {
    const settings = await this.#xert.liveSettings();
    if (!settings.enabled) throw Object.assign(new Error("live_disabled"), { code: "live_disabled" });
    if (settings.role !== "receiver") throw Object.assign(new Error("not_receiver"), { code: "not_receiver" });
    this.#settings = settings;
    this.#open();
    this.#watchdog = setInterval(() => this.#checkStale(), 1000);
    this.#keepalive = setInterval(() => this.#repeatCommand(), KEEPALIVE_MS);
  }

  /** Whether this app may set the gradient: the scope, and no final refusal from the Xert app. */
  get canControlResistance() {
    if (!this.#settings?.control) return false;
    if (this.trainer && this.trainer.controllable === false) return false;
    return !FINAL_REASONS.includes(this.trainer?.reason);
  }

  get controlBlocked() {
    return this.trainer?.reason === "busy";
  }

  /** In control when the Xert app names this page's peer as the controller. */
  get inControl() {
    return Boolean(this.trainer?.controller) && this.trainer.controller === this.#peer;
  }

  /** The road's gradient, in percent. Sent as a new command, at most two a second. */
  async setGrade(gradePercent) {
    if (!this.#settings?.control) return;
    const grade = Math.round(Number(gradePercent) * 10) / 10;
    if (!Number.isFinite(grade)) return;
    if (this.#command?.mode === "sim" && this.#command.grade === grade && !FINAL_REASONS.includes(this.trainer?.reason)) return;
    const wait = this.#lastCommandAt + MIN_COMMAND_MS - this.#now();
    if (wait > 0) {
      this.#pendingGrade = grade;
      this.#pendingTimer ??= setTimeout(() => {
        this.#pendingTimer = null;
        const pending = this.#pendingGrade;
        this.#pendingGrade = null;
        if (pending !== null) this.setGrade(pending);
      }, wait);
      return;
    }
    this.#sendCommand({ mode: "sim", grade });
  }

  /** ERG is not part of Live Data version 1: the gradient only. */
  async setTargetPower() {}

  /** Hands the trainer back to the Xert app. */
  releaseTrainer() {
    if (this.#command && this.#command.mode !== "release") this.#sendCommand({ mode: "release" });
  }

  disconnect() {
    this.releaseTrainer();
    this.#stopped = true;
    for (const timer of [this.#watchdog, this.#keepalive]) clearInterval(timer);
    clearTimeout(this.#reconnectTimer);
    clearTimeout(this.#pendingTimer);
    this.#ws?.close();
    this.#setState("closed");
    this.connected = false;
  }

  // ----------------------------------------------------------------- websocket

  #open() {
    const { host, port, key } = this.#settings.ws;
    const scheme = Number(port) === 80 ? "ws" : "wss";
    const ws = new this.#WebSocket(`${scheme}://${host}:${port}/app/${key}?protocol=7&client=openradlr&version=1.0&flash=false`);
    this.#ws = ws;
    ws.onmessage = (event) => this.#onMessage(event.data);
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.connected = false;
      if (this.#stopped) return;
      this.#setState("connecting");
      // 1, 2, 5, then 10 s between tries
      const delay = [1000, 2000, 5000][this.#attempt] ?? 10_000;
      this.#attempt += 1;
      this.#reconnectTimer = setTimeout(() => this.#open(), delay);
    };
  }

  #send(event, data, channel = this.#settings.channel) {
    if (this.#ws?.readyState !== 1) return false;
    this.#ws.send(JSON.stringify({ event, data, channel }));
    return true;
  }

  async #subscribe(channel) {
    try {
      const auth = await this.#xert.liveAuth(this.#socketId, channel);
      this.#ws?.send(JSON.stringify({ event: "pusher:subscribe", data: { channel, auth: auth.auth, channel_data: auth.channel_data } }));
    } catch (error) {
      this.emit("error", Object.assign(error, { code: error.code ?? "auth_failed" }));
    }
  }

  #onMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    let data = message.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {}
    }
    switch (message.event) {
      case "pusher:connection_established":
        this.#socketId = data.socket_id;
        this.#attempt = 0;
        this.#subscribe(this.#settings.channel);
        if (this.#settings.location?.channel) this.#subscribe(this.#settings.location.channel);
        return;
      case "pusher:ping":
        this.#ws.send(JSON.stringify({ event: "pusher:pong", data: {} }));
        return;
      case "pusher_internal:subscription_succeeded":
        if (message.channel === this.#settings.channel) {
          this.connected = true;
          this.#setState("waiting");
          // After a reconnect the Xert app has to hear the current gradient again.
          if (this.#command) this.#send("client-control", this.#command);
        }
        return;
      case "pusher:error":
        this.emit("error", Object.assign(new Error(data?.message ?? "websocket error"), { code: data?.code }));
        return;
    }
    if (!message.event?.startsWith("client-")) return;
    // Trust only the source: Reverb stamps the sender's member id on every relayed client event.
    if (message.user_id !== this.#settings.source_id) {
      if (!message.user_id) this.stats.untrusted += 1;
      return;
    }
    if (!data || typeof data !== "object" || (data.v ?? 1) > 1) return;
    switch (message.event) {
      case "client-sample":
        return this.#onSample(data);
      case "client-location":
        return this.emit("location", data);
      case "client-trainer":
        return this.#onTrainer(data);
      case "client-ready":
        if (this.#command) this.#send("client-control", this.#command);
        return;
    }
  }

  #onSample(sample) {
    const last = this.#lastSeq.get(sample.sid);
    if (last !== undefined && sample.seq <= last) {
      this.stats.late += 1;
      return;
    }
    this.#lastSeq.set(sample.sid, sample.seq);
    this.stats.samples += 1;
    this.#lastSampleAt = this.#now();
    this.#setState("relay");
    this.emit("sample", sample);
    this.emit("data", {
      power: sample.power ?? 0,
      cadence: sample.cadence ?? 0,
      ...(sample.heart_rate != null && { heartRate: sample.heart_rate }),
    });
  }

  #onTrainer(status) {
    const before = this.canControlResistance;
    this.trainer = status;
    this.emit("trainer", { ...status, in_control: this.inControl });
    if (before !== this.canControlResistance) this.emit("control");
  }

  #checkStale() {
    if (this.state === "relay" && this.#now() - this.#lastSampleAt > STALE_MS) this.#setState("waiting");
  }

  #setState(state) {
    if (state === this.state) return;
    this.state = state;
    this.emit("state", state);
  }

  // ------------------------------------------------------------ trainer control

  #sendCommand(fields) {
    this.#controlSeq += 1;
    this.#command = { v: 1, peer: this.#peer, seq: this.#controlSeq, ...fields };
    this.#lastCommandAt = this.#now();
    this.#send("client-control", this.#command);
  }

  /** The keep-alive: the latest command again, same seq, until the Xert app refuses or ends control. */
  #repeatCommand() {
    if (!this.#command || this.#command.mode !== "sim") return;
    if (FINAL_REASONS.includes(this.trainer?.reason)) return;
    this.#send("client-control", this.#command);
  }
}
