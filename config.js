/* PhoneView receiver configuration.
 * Edit signalingServer after deploying the Cloudflare Worker, e.g.
 *   "wss://phoneview-signaling.<your-subdomain>.workers.dev"
 * For LAN testing with cloudflare-worker/dev-server.js use e.g.
 *   "ws://192.168.1.10:8787"
 * Precedence: ?server= URL param > Settings (localStorage) > this file.
 * The placeholder below is intentionally not a real server; the receiver
 * shows a "set server" warning until it is replaced. */
window.PHONEVIEW_CONFIG = {
  signalingServer: "wss://phoneview-signaling.sahayapp-global.workers.dev",
  receiverName: "PhoneView Receiver",
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" }
  ],
  maxFileBytes: 100 * 1024 * 1024
};
