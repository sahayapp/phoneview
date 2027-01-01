/* PhoneView signaling: Cloudflare Worker + Durable Object rooms.
 *
 *   GET /                     -> health JSON
 *   GET /ws?room=ABC123&role=receiver|phone   (WebSocket upgrade)
 *
 * One Durable Object per room code. It relays offer/answer/ice/hello
 * verbatim between the two peers and emits joined/paired/peer-left/error.
 * No secrets, no storage of message content. Protocol: ../../shared/protocol.md
 *
 * RoomCore is transport-free so dev-server.js and the unit tests reuse the
 * exact same logic as the Durable Object.
 */

export const MAX_MESSAGE_BYTES = 65536;
export const MAX_SDP_CHARS = 60000;
const ROLES = ['receiver', 'phone'];
const RELAY_TYPES = ['offer', 'answer', 'ice', 'hello'];
const IDLE_CLOSE_MS = 30 * 60 * 1000;

export function parseJoin(url) {
  const room = (url.searchParams.get('room') || '').toUpperCase();
  const role = url.searchParams.get('role') || '';
  if (!/^[A-Z0-9]{6}$/.test(room)) {
    return { ok: false, status: 400, message: 'room must be 6 characters A-Z0-9' };
  }
  if (!ROLES.includes(role)) {
    return { ok: false, status: 400, message: 'role must be receiver or phone' };
  }
  // Optional token param is accepted and ignored in protocol v1.
  return { ok: true, room, role };
}

export function validateRelay(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    return 'message must be a JSON object with a type';
  }
  if (msg.type === 'ping') return null;
  if (!RELAY_TYPES.includes(msg.type)) return 'unsupported message type: ' + msg.type;
  if (msg.type === 'offer' || msg.type === 'answer') {
    if (typeof msg.sdp !== 'string' || msg.sdp.length === 0) return msg.type + ' requires an sdp string';
    if (msg.sdp.length > MAX_SDP_CHARS) return 'sdp too large';
  }
  if (msg.type === 'ice') {
    if (msg.candidate !== undefined && msg.candidate !== null &&
        (typeof msg.candidate !== 'string' || msg.candidate.length > 2000)) {
      return 'ice candidate must be a short string';
    }
    if (msg.sdpMid !== undefined && msg.sdpMid !== null && typeof msg.sdpMid !== 'string') {
      return 'ice sdpMid must be a string or null';
    }
    if (msg.sdpMLineIndex !== undefined && msg.sdpMLineIndex !== null &&
        !Number.isInteger(msg.sdpMLineIndex)) {
      return 'ice sdpMLineIndex must be an integer or null';
    }
  }
  if (msg.type === 'hello') {
    if (msg.name !== undefined && (typeof msg.name !== 'string' || msg.name.length > 60)) {
      return 'hello name must be a string of at most 60 characters';
    }
  }
  return null;
}

/**
 * One room, at most one socket per role.
 * Socket adapter interface: { send(string), close(code, reason) }.
 */
export class RoomCore {
  constructor(room) {
    this.room = room;
    this.peers = new Map(); // role -> adapter
    this.lastActivity = Date.now();
  }

  get size() { return this.peers.size; }
  otherRole(role) { return role === 'receiver' ? 'phone' : 'receiver'; }

  sendTo(role, obj) {
    const peer = this.peers.get(role);
    if (peer) {
      try { peer.send(JSON.stringify(obj)); } catch (e) { /* dead socket; close handler cleans up */ }
    }
  }

  join(role, socket) {
    this.lastActivity = Date.now();
    const existing = this.peers.get(role);
    if (existing && existing !== socket) {
      // Reconnect with the same role replaces the stale socket.
      try { existing.close(4000, 'replaced by new connection'); } catch (e) {}
    }
    this.peers.set(role, socket);
    this.sendTo(role, { type: 'joined', role, room: this.room });
    if (this.peers.size === 2) {
      this.sendTo('receiver', { type: 'paired' });
      this.sendTo('phone', { type: 'paired' });
    }
  }

  /** Restore a hibernated socket without emitting joined/paired. */
  restore(role, socket) {
    this.peers.set(role, socket);
  }

  leave(role, socket) {
    if (this.peers.get(role) !== socket) return; // already replaced
    this.peers.delete(role);
    this.lastActivity = Date.now();
    this.sendTo(this.otherRole(role), { type: 'peer-left' });
  }

  message(role, raw) {
    this.lastActivity = Date.now();
    const text = typeof raw === 'string' ? raw : String(raw);
    if (text.length > MAX_MESSAGE_BYTES) {
      this.sendTo(role, { type: 'error', message: 'message too large' });
      return;
    }
    let msg;
    try { msg = JSON.parse(text); } catch (e) {
      this.sendTo(role, { type: 'error', message: 'message is not valid JSON' });
      return;
    }
    if (msg && msg.type === 'ping') {
      this.sendTo(role, { type: 'pong' });
      return;
    }
    const problem = validateRelay(msg);
    if (problem) {
      this.sendTo(role, { type: 'error', message: problem });
      return;
    }
    const peer = this.peers.get(this.otherRole(role));
    if (!peer) {
      this.sendTo(role, { type: 'error', message: 'peer not connected' });
      return;
    }
    try { peer.send(text); } catch (e) { /* verbatim relay */ }
  }
}

/* ---------------- Durable Object ---------------- */

export class SignalRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.core = new RoomCore('unknown');
    this.adapters = new WeakMap();
    // Rebuild room state after hibernation from surviving sockets.
    for (const ws of ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() || {};
      if (att.room) this.core.room = att.room;
      if (ROLES.includes(att.role)) this.core.restore(att.role, this.adapterFor(ws));
    }
  }

  adapterFor(ws) {
    let adapter = this.adapters.get(ws);
    if (!adapter) {
      adapter = {
        send: (text) => ws.send(text),
        close: (code, reason) => { try { ws.close(code, reason); } catch (e) {} }
      };
      this.adapters.set(ws, adapter);
    }
    return adapter;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const join = parseJoin(url);
    if (!join.ok) return json({ type: 'error', message: join.message }, join.status);
    if (request.headers.get('Upgrade') !== 'websocket') {
      return json({ type: 'error', message: 'expected WebSocket upgrade' }, 426);
    }
    this.core.room = join.room;
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ room: join.room, role: join.role });
    this.core.join(join.role, this.adapterFor(server));
    await this.ctx.storage.setAlarm(Date.now() + IDLE_CLOSE_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    const att = ws.deserializeAttachment() || {};
    if (!ROLES.includes(att.role)) return;
    this.core.message(att.role, typeof message === 'string' ? message : '');
    // No alarm write per message: alarm() reschedules itself from
    // lastActivity while the room is still active.
  }

  webSocketClose(ws) {
    const att = ws.deserializeAttachment() || {};
    if (ROLES.includes(att.role)) this.core.leave(att.role, this.adapterFor(ws));
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }

  async alarm() {
    // Close rooms idle for 30 minutes so stale codes cannot be rejoined
    // forever; active rooms push the alarm forward on every message.
    if (Date.now() - this.core.lastActivity >= IDLE_CLOSE_MS - 1000) {
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.close(4001, 'room idle timeout'); } catch (e) {}
      }
      this.core.peers.clear();
    } else if (this.ctx.getWebSockets().length > 0) {
      await this.ctx.storage.setAlarm(this.core.lastActivity + IDLE_CLOSE_MS);
    }
  }
}

/* ---------------- Worker entry ---------------- */

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*'
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '/health') {
      return json({ ok: true, service: 'phoneview-signaling', protocol: 1 });
    }
    if (url.pathname !== '/ws') {
      return json({ type: 'error', message: 'not found' }, 404);
    }
    const join = parseJoin(url);
    if (!join.ok) return json({ type: 'error', message: join.message }, join.status);
    if (request.headers.get('Upgrade') !== 'websocket') {
      return json({ type: 'error', message: 'expected WebSocket upgrade' }, 426);
    }
    const id = env.SIGNAL_ROOMS.idFromName(join.room);
    const stub = env.SIGNAL_ROOMS.get(id);
    return stub.fetch(request);
  }
};
