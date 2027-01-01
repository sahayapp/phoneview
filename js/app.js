/* PhoneView projector receiver.
 * Vanilla JS (ES2017-ish for Android 9 / 2GB browsers), no dependencies.
 * Protocol: see ../shared/protocol.md - phone offers, receiver answers,
 * data channel "control" carries JSON commands + binary file chunks. */
(function () {
  'use strict';

  var cfg = window.PHONEVIEW_CONFIG || {};
  var CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  var $ = function (id) { return document.getElementById(id); };

  var state = {
    view: 'home',
    server: '',
    room: '',
    ws: null,
    wsRetryMs: 1000,
    wsTimer: null,
    wsWanted: true,
    pingTimer: null,
    paired: false,
    peerName: '',
    pc: null,
    dc: null,
    pendingIce: [],
    connected: false,
    cursor: { x: 0.5, y: 0.5, visible: false },
    volume: 1,
    muted: false,
    files: [],           // {id,name,mime,size,url,blob}
    fileSeq: 0,
    transfer: null,      // {name,mime,size,parts,received,open,id,lastProgressSent}
    slides: [],          // {kind:'image'|'pdf', url, name}
    slideIndex: 0,
    browserUrl: '',
    ytPlaying: false
  };

  /* ---------- small helpers ---------- */
  function log(msg) {
    var el = $('log');
    var line = new Date().toLocaleTimeString() + '  ' + msg;
    if (el) {
      el.textContent = (el.textContent + line + '\n').split('\n').slice(-60).join('\n');
      el.scrollTop = el.scrollHeight;
    }
    if (window.console) console.log('[PhoneView]', msg);
  }
  var toastTimer = null;
  function toast(msg, ms) {
    var el = $('toast');
    el.textContent = msg; el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, ms || 3200);
  }
  function setStatus(kind, text) {
    $('status').className = 'status status-' + kind;
    $('status-text').textContent = text;
    updateConnInfo();
  }
  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function safePlay(v) {
    try { var p = v.play(); if (p && p.catch) p.catch(function () {}); } catch (e) {}
  }
  function normalizeServer(raw) {
    if (!raw) return '';
    var s = String(raw).trim();
    if (!s) return '';
    if (/^https:\/\//i.test(s)) s = 'wss://' + s.slice(8);
    else if (/^http:\/\//i.test(s)) s = 'ws://' + s.slice(7);
    else if (!/^wss?:\/\//i.test(s)) s = 'wss://' + s;
    s = s.replace(/\/+$/, '').replace(/\/ws$/i, '');
    return s;
  }
  function isPlaceholder(server) {
    return !server || /YOUR-SUBDOMAIN|example\.|placeholder/i.test(server);
  }
  function newRoomCode() {
    var out = '', buf = new Uint8Array(6), i;
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(buf);
    else for (i = 0; i < 6; i++) buf[i] = Math.floor(Math.random() * 256);
    for (i = 0; i < 6; i++) out += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
    return out;
  }
  function store(key, val) {
    try { if (val === null) localStorage.removeItem(key); else localStorage.setItem(key, val); } catch (e) {}
  }
  function read(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }

  /* ---------- theme / fullscreen ---------- */
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    store('phoneview-theme', theme);
  }
  function toggleTheme() {
    var cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  }
  function setFullscreen(on) {
    try {
      if (on && !document.fullscreenElement) {
        var p = document.documentElement.requestFullscreen();
        if (p && p.catch) p.catch(function () { toast('Fullscreen was blocked by the browser'); });
      } else if (!on && document.fullscreenElement) document.exitFullscreen();
    } catch (e) { toast('Fullscreen not available here'); }
  }

  /* ---------- views ---------- */
  var VIEW_IDS = ['home', 'mirroring', 'browser', 'youtube', 'video', 'presentation', 'files', 'settings', 'controller'];
  function showView(view) {
    if (VIEW_IDS.indexOf(view) === -1) view = 'home';
    state.view = view;
    VIEW_IDS.forEach(function (v) {
      $('view-' + v).classList.toggle('active', v === view);
    });
    if (view === 'files') renderFiles();
    sendDc({ type: 'state', view: view });
  }
  function openTile(view) {
    if (view === 'connect') { showView('home'); toast('Scan the QR code or type the pairing code on your phone'); return; }
    if (view === 'facebook') { openUrl('https://www.facebook.com/'); return; }
    showView(view);
  }

  /* ---------- pairing panel ---------- */
  function renderPairing() {
    $('pair-code').textContent = state.room;
    var codes = document.querySelectorAll('.code-inline');
    for (var i = 0; i < codes.length; i++) codes[i].textContent = state.room;
    $('server-line').textContent = state.server ? 'Server: ' + state.server : 'No server set';
    $('server-warning').hidden = !isPlaceholder(state.server);
    $('peer-line').textContent = state.paired
      ? ('Phone paired' + (state.peerName ? ': ' + state.peerName : ''))
      : 'Waiting for phone…';
    try {
      var qrPayload = /^https?:$/.test(window.location.protocol)
        ? window.location.origin + window.location.pathname + '?mode=phone&room=' + state.room
        : JSON.stringify({ server: state.server, room: state.room });
      window.PhoneViewQR.draw($('qr'), qrPayload, 264);
    } catch (e) {
      log('QR error: ' + e.message);
      toast('QR code could not be drawn - use the pairing code');
    }
    updateConnInfo();
  }
  function updateConnInfo() {
    var el = $('conn-info');
    if (!el) return;
    el.textContent =
      'Server: ' + (state.server || '(not set)') +
      '  ·  Code: ' + state.room +
      '  ·  Signaling: ' + (state.ws && state.ws.readyState === 1 ? 'connected' : 'disconnected') +
      '  ·  Phone: ' + (state.connected ? 'connected' : state.paired ? 'paired' : 'not paired') +
      (state.peerName ? ' (' + state.peerName + ')' : '');
  }

  /* ---------- signaling ---------- */
  function connectSignaling() {
    clearTimeout(state.wsTimer);
    if (state.ws) {
      try { state.ws.onclose = null; state.ws.close(); } catch (e) {}
      state.ws = null;
    }
    if (isPlaceholder(state.server)) {
      setStatus('offline', 'Set signaling server in Settings');
      renderPairing();
      return;
    }
    var url = state.server + '/ws?room=' + encodeURIComponent(state.room) + '&role=receiver';
    log('Signaling connect ' + url);
    setStatus('waiting', 'Connecting… code ' + state.room);
    var ws;
    try { ws = new WebSocket(url); } catch (e) {
      log('WebSocket error: ' + e.message);
      scheduleReconnect();
      return;
    }
    state.ws = ws;
    ws.onopen = function () {
      state.wsRetryMs = 1000;
      log('Signaling open');
      clearInterval(state.pingTimer);
      state.pingTimer = setInterval(function () {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping' }));
      }, 25000);
    };
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { log('Bad signaling message'); return; }
      onSignal(msg);
    };
    ws.onerror = function () { log('Signaling socket error'); };
    ws.onclose = function (ev) {
      clearInterval(state.pingTimer);
      if (state.ws === ws) state.ws = null;
      state.paired = false;
      log('Signaling closed (' + ev.code + ')');
      if (state.wsWanted) {
        setStatus('offline', 'Signaling lost - reconnecting…');
        scheduleReconnect();
      }
      renderPairing();
    };
  }
  function scheduleReconnect() {
    clearTimeout(state.wsTimer);
    var wait = state.wsRetryMs;
    state.wsRetryMs = Math.min(state.wsRetryMs * 2, 15000);
    state.wsTimer = setTimeout(connectSignaling, wait);
  }
  function sendSignal(msg) {
    if (state.ws && state.ws.readyState === 1) state.ws.send(JSON.stringify(msg));
    else log('Cannot send ' + msg.type + ': signaling not open');
  }
  function onSignal(msg) {
    switch (msg.type) {
      case 'joined':
        log('Joined room ' + msg.room + ' as ' + msg.role);
        setStatus('waiting', 'Waiting for phone · code ' + state.room);
        renderPairing();
        break;
      case 'paired':
        state.paired = true;
        log('Phone paired');
        setStatus('paired', 'Phone paired - starting…');
        sendSignal({ type: 'hello', name: cfg.receiverName || 'PhoneView Receiver', protocol: 1 });
        renderPairing();
        break;
      case 'peer-left':
        log('Phone left');
        state.paired = false; state.peerName = '';
        teardownPeer('Phone disconnected');
        setStatus('waiting', 'Waiting for phone · code ' + state.room);
        renderPairing();
        break;
      case 'hello':
        state.peerName = String(msg.name || '').slice(0, 60);
        log('Hello from ' + state.peerName);
        renderPairing();
        break;
      case 'offer':
        handleOffer(msg.sdp);
        break;
      case 'ice':
        handleIce(msg);
        break;
      case 'error':
        log('Server error: ' + msg.message);
        toast('Server: ' + msg.message);
        break;
      case 'pong':
        break;
      default:
        log('Unknown signaling message: ' + msg.type);
    }
  }

  /* ---------- WebRTC receiver ---------- */
  function ensurePeer() {
    if (state.pc) return state.pc;
    var pc = new RTCPeerConnection({ iceServers: cfg.iceServers || [] });
    state.pc = pc;
    state.pendingIce = [];
    pc.onicecandidate = function (ev) {
      if (ev.candidate) {
        sendSignal({
          type: 'ice',
          candidate: ev.candidate.candidate,
          sdpMid: ev.candidate.sdpMid,
          sdpMLineIndex: ev.candidate.sdpMLineIndex
        });
      } else {
        sendSignal({ type: 'ice', candidate: '', sdpMid: null, sdpMLineIndex: null });
      }
    };
    pc.ontrack = function (ev) {
      log('Remote track: ' + ev.track.kind);
      var video = $('mirror-video');
      var stream = (ev.streams && ev.streams[0]) || video.srcObject || new MediaStream();
      if (!ev.streams || !ev.streams[0]) stream.addTrack(ev.track);
      if (video.srcObject !== stream) video.srcObject = stream;
      video.muted = state.muted;
      video.volume = state.volume;
      var p = video.play();
      if (p && p.catch) p.catch(function () {
        video.muted = true;
        video.play().catch(function () {});
        toast('Tap the screen once to enable sound');
      });
      if (ev.track.kind === 'video') {
        var showMirror = function () { $('mirror-empty').hidden = true; showView('mirroring'); };
        if (!ev.track.muted) showMirror();
        ev.track.onunmute = showMirror;
        ev.track.onmute = function () { $('mirror-empty').hidden = false; };
      }
      ev.track.onended = function () { $('mirror-empty').hidden = false; };
    };
    pc.ondatachannel = function (ev) {
      log('Data channel: ' + ev.channel.label);
      setupDataChannel(ev.channel);
    };
    pc.onconnectionstatechange = function () {
      log('Peer connection: ' + pc.connectionState);
      if (pc.connectionState === 'connected') {
        state.connected = true;
        setStatus('connected', 'Connected' + (state.peerName ? ' · ' + state.peerName : ''));
        updateMirrorInfo();
      } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
        state.connected = false;
        setStatus('paired', 'Connection ' + pc.connectionState + '…');
        if (pc.connectionState === 'failed') toast('Connection failed - check both devices are online, then reconnect from the phone');
      } else if (pc.connectionState === 'closed') {
        state.connected = false;
      }
      updateConnInfo();
    };
    pc.oniceconnectionstatechange = function () {
      log('ICE: ' + pc.iceConnectionState);
    };
    return pc;
  }
  function handleOffer(sdp) {
    if (typeof sdp !== 'string' || !sdp) { log('Offer without SDP ignored'); return; }
    var earlyIce = state.pendingIce; // candidates may race ahead of the offer
    teardownPeer(null, true); // fresh PC for every offer (phone reconnects)
    state.pendingIce = earlyIce;
    var pc = ensurePeer();
    pc.setRemoteDescription({ type: 'offer', sdp: sdp })
      .then(function () {
        var queued = state.pendingIce; state.pendingIce = [];
        queued.forEach(function (c) { pc.addIceCandidate(c).catch(function () {}); });
        return pc.createAnswer();
      })
      .then(function (answer) { return pc.setLocalDescription(answer); })
      .then(function () {
        sendSignal({ type: 'answer', sdp: pc.localDescription.sdp });
        log('Answer sent');
      })
      .catch(function (e) {
        log('Offer handling failed: ' + e.message);
        toast('Could not start mirroring: ' + e.message);
      });
  }
  function handleIce(msg) {
    if (!msg.candidate) return; // end-of-candidates
    var cand = {
      candidate: msg.candidate,
      sdpMid: (msg.sdpMid === undefined ? null : msg.sdpMid),
      sdpMLineIndex: (msg.sdpMLineIndex === undefined ? null : msg.sdpMLineIndex)
    };
    if (state.pc && state.pc.remoteDescription) {
      state.pc.addIceCandidate(cand).catch(function (e) { log('ICE add failed: ' + e.message); });
    } else {
      state.pendingIce.push(cand);
    }
  }
  function teardownPeer(reason, keepStatus) {
    if (state.dc) { try { state.dc.close(); } catch (e) {} state.dc = null; }
    if (state.pc) { try { state.pc.close(); } catch (e) {} state.pc = null; }
    state.pendingIce = [];
    state.connected = false;
    var video = $('mirror-video');
    if (video.srcObject) {
      video.srcObject.getTracks().forEach(function (t) { t.stop(); });
      video.srcObject = null;
    }
    $('mirror-empty').hidden = false;
    cancelTransfer(true);
    if (reason) toast(reason);
    if (!keepStatus) updateConnInfo();
  }
  function updateMirrorInfo() {
    var v = $('mirror-video');
    $('mirror-info').textContent = state.connected
      ? ('Mirroring' + (v.videoWidth ? ' · ' + v.videoWidth + '×' + v.videoHeight : ''))
      : '';
  }

  /* ---------- data channel: control + files ---------- */
  function setupDataChannel(dc) {
    state.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.onopen = function () {
      log('Control channel open');
      sendDc({ type: 'state', view: state.view });
    };
    dc.onclose = function () { log('Control channel closed'); if (state.dc === dc) state.dc = null; };
    dc.onerror = function () { log('Control channel error'); };
    dc.onmessage = function (ev) {
      if (typeof ev.data === 'string') {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { log('Bad control JSON'); return; }
        onControl(msg);
      } else {
        onFileChunk(ev.data);
      }
    };
  }
  function sendDc(msg) {
    if (state.dc && state.dc.readyState === 'open') {
      try { state.dc.send(JSON.stringify(msg)); } catch (e) {}
    }
  }
  function onControl(msg) {
    if (msg.type === 'cmd') { handleCommand(msg); return; }
    if (msg.type === 'file-start') { startTransfer(msg); return; }
    if (msg.type === 'file-end') { finishTransfer(); return; }
    if (msg.type === 'file-cancel') { cancelTransfer(); toast('File transfer cancelled'); return; }
    log('Unknown control message: ' + msg.type);
    sendDc({ type: 'error', message: 'unknown message type: ' + msg.type });
  }

  function handleCommand(msg) {
    var action = msg.action;
    switch (action) {
      case 'pointer': moveCursor(msg.x, msg.y); break;
      case 'click':
        if (typeof msg.x === 'number') moveCursor(msg.x, msg.y);
        clickAtCursor(false); break;
      case 'rightclick':
        if (typeof msg.x === 'number') moveCursor(msg.x, msg.y);
        clickAtCursor(true); break;
      case 'scroll': doScroll(msg.dx || 0, msg.dy || 0); break;
      case 'key': doKey(String(msg.key || '')); break;
      case 'text': doText(String(msg.text || '')); break;
      case 'back': doBack(); break;
      case 'home': showView('home'); break;
      case 'fullscreen':
        if (msg.cmd === 'on') setFullscreen(true);
        else if (msg.cmd === 'off') setFullscreen(false);
        else setFullscreen(!document.fullscreenElement);
        break;
      case 'media': mediaCommand(String(msg.cmd || '')); break;
      case 'volume': volumeCommand(msg); break;
      case 'open-url': openUrl(String(msg.url || '')); break;
      case 'youtube': openYoutube(String(msg.url || '')); break;
      case 'presentation': presentationCommand(msg); break;
      case 'disconnect':
        teardownPeer('Disconnected by phone');
        state.paired = false; state.peerName = '';
        showView('home');
        setStatus('waiting', 'Waiting for phone · code ' + state.room);
        renderPairing();
        break;
      default:
        log('Unknown action: ' + action);
        sendDc({ type: 'error', message: 'unknown action: ' + action });
        return;
    }
    if (action !== 'pointer') sendDc({ type: 'ack', action: action });
  }

  /* ---------- virtual cursor / pointer ---------- */
  function moveCursor(x, y) {
    if (typeof x !== 'number' || typeof y !== 'number') return;
    state.cursor.x = Math.min(1, Math.max(0, x));
    state.cursor.y = Math.min(1, Math.max(0, y));
    state.cursor.visible = true;
    var el = $('cursor');
    el.hidden = false;
    el.style.left = (state.cursor.x * window.innerWidth) + 'px';
    el.style.top = (state.cursor.y * window.innerHeight) + 'px';
  }
  function elementAtCursor() {
    var el = $('cursor');
    el.hidden = true;
    var target = document.elementFromPoint(
      state.cursor.x * window.innerWidth, state.cursor.y * window.innerHeight);
    el.hidden = !state.cursor.visible;
    return target;
  }
  function clickAtCursor(right) {
    var target = elementAtCursor();
    if (!target) return;
    var x = state.cursor.x * window.innerWidth, y = state.cursor.y * window.innerHeight;
    if (target.tagName === 'IFRAME') {
      toast('Tap inside web pages is limited by the browser - use scroll / keys, or open in a new tab');
      return;
    }
    var opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: right ? 2 : 0 };
    target.dispatchEvent(new MouseEvent('mousedown', opts));
    target.dispatchEvent(new MouseEvent('mouseup', opts));
    if (right) target.dispatchEvent(new MouseEvent('contextmenu', opts));
    else if (typeof target.click === 'function') target.click();
    if (target.focus && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'BUTTON')) target.focus();
  }
  function doScroll(dx, dy) {
    var target = elementAtCursor();
    var node = target;
    while (node && node !== document.body) {
      if (node.scrollHeight > node.clientHeight + 4 || node.scrollWidth > node.clientWidth + 4) {
        node.scrollBy(dx, dy);
        return;
      }
      node = node.parentElement;
    }
    var view = $('view-' + state.view);
    if (view) view.scrollBy(dx, dy);
    window.scrollBy(dx, dy);
  }

  /* ---------- keyboard / text / navigation ---------- */
  function doKey(key) {
    if (!key) return;
    var active = document.activeElement;
    var typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
    if (key === 'Escape' || key === 'BrowserBack') { doBack(); return; }
    if (key === 'MediaPlayPause' || key === ' ') {
      if (!typing) { mediaCommand('toggle'); if (key === ' ') return; }
    }
    if (key === 'MediaTrackNext') { mediaCommand('next'); return; }
    if (key === 'MediaTrackPrevious') { mediaCommand('prev'); return; }
    if (key === 'AudioVolumeUp') { volumeCommand({ cmd: 'up' }); return; }
    if (key === 'AudioVolumeDown') { volumeCommand({ cmd: 'down' }); return; }
    if (key === 'AudioVolumeMute') { volumeCommand({ cmd: 'toggle-mute' }); return; }
    if (!typing && state.view === 'presentation' &&
        (key === 'ArrowRight' || key === 'PageDown')) { presentationCommand({ cmd: 'next' }); return; }
    if (!typing && state.view === 'presentation' &&
        (key === 'ArrowLeft' || key === 'PageUp')) { presentationCommand({ cmd: 'prev' }); return; }
    if (!typing && key.indexOf('Arrow') === 0) { moveFocus(key); return; }
    if (typing) {
      if (key === 'Enter') {
        var form = active.form;
        if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      } else if (key === 'Backspace') {
        active.value = active.value.slice(0, -1);
      } else if (key.length === 1) {
        active.value += key;
      }
      active.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    if (key === 'Enter' && active && typeof active.click === 'function' && active !== document.body) {
      active.click();
    } else if (key.length === 1) {
      doText(key);
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: key, bubbles: true }));
  }
  function doText(text) {
    if (!text) return;
    var active = document.activeElement;
    if (!active || (active.tagName !== 'INPUT' && active.tagName !== 'TEXTAREA')) {
      // Route text to the obvious input of the current view.
      if (state.view === 'browser' || state.view === 'facebook') active = $('browser-url');
      else if (state.view === 'youtube') active = $('youtube-url');
      else { toast(text); return; }
      active.focus();
    }
    active.value += text;
    active.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function doBack() {
    if (state.view === 'browser' && state.browserUrl) {
      try { $('browser-frame').contentWindow.history.back(); return; } catch (e) {}
    }
    if (state.view !== 'home') showView('home');
  }
  function moveFocus(key) {
    var items = Array.prototype.slice.call(
      document.querySelectorAll('#view-' + state.view + ' button, #view-' + state.view + ' input, #topbar button'));
    items = items.filter(function (el) { return el.offsetParent !== null; });
    if (!items.length) return;
    var cur = items.indexOf(document.activeElement);
    var cols = state.view === 'home' ? 3 : 1;
    var next = cur;
    if (cur === -1) next = 0;
    else if (key === 'ArrowRight') next = Math.min(items.length - 1, cur + 1);
    else if (key === 'ArrowLeft') next = Math.max(0, cur - 1);
    else if (key === 'ArrowDown') next = Math.min(items.length - 1, cur + cols);
    else if (key === 'ArrowUp') next = Math.max(0, cur - cols);
    items[next].focus();
  }

  /* ---------- browser / youtube ---------- */
  function normalizeUrl(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (/^[\w-]+(\.[\w-]+)+([/?#:].*)?$/.test(s)) return 'https://' + s;
    return 'https://duckduckgo.com/?q=' + encodeURIComponent(s);
  }
  function openUrl(raw) {
    var url = normalizeUrl(raw);
    if (!url) { toast('No address given'); return; }
    state.browserUrl = url;
    $('browser-url').value = url;
    $('browser-empty').hidden = true;
    $('browser-frame').src = url;
    showView('browser');
    log('Open URL ' + url);
  }
  function youtubeId(raw) {
    var s = String(raw || '').trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    var m = s.match(/(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    return m ? m[1] : null;
  }
  function openYoutube(raw) {
    var id = youtubeId(raw);
    if (!id) {
      // Not a video link: fall back to the browser view (search page etc).
      if (/youtube\.com|youtu\.be/i.test(raw)) { openUrl(raw); return; }
      toast('That does not look like a YouTube link');
      showView('youtube');
      return;
    }
    $('youtube-url').value = 'https://www.youtube.com/watch?v=' + id;
    $('youtube-empty').hidden = true;
    $('youtube-frame').src =
      'https://www.youtube-nocookie.com/embed/' + id +
      '?autoplay=1&rel=0&enablejsapi=1';
    showView('youtube');
    log('YouTube ' + id);
  }
  function youtubeCommand(func) {
    var frame = $('youtube-frame');
    if (frame.contentWindow) {
      frame.contentWindow.postMessage(JSON.stringify({
        event: 'command', func: func, args: []
      }), '*');
    }
  }

  /* ---------- media / volume ---------- */
  function activeMedia() {
    if (state.view === 'mirroring') return $('mirror-video');
    return $('media-video');
  }
  function mediaCommand(cmd) {
    if (cmd === 'playpause') cmd = 'toggle'; // alias used by Android app
    if (state.view === 'youtube') {
      if (cmd === 'play') youtubeCommand('playVideo');
      else if (cmd === 'pause' || cmd === 'stop') youtubeCommand('pauseVideo');
      else if (cmd === 'toggle') youtubeCommand(state.ytPlaying ? 'pauseVideo' : 'playVideo');
      else if (cmd === 'mute') youtubeCommand('mute');
      else if (cmd === 'unmute') youtubeCommand('unMute');
      else if (cmd === 'next' || cmd === 'prev') presentationCommand({ cmd: cmd });
      return;
    }
    if (state.view === 'presentation' && (cmd === 'next' || cmd === 'prev')) {
      presentationCommand({ cmd: cmd }); return;
    }
    var v = activeMedia();
    switch (cmd) {
      case 'play': safePlay(v); break;
      case 'pause': v.pause(); break;
      case 'toggle': if (v.paused) safePlay(v); else v.pause(); break;
      case 'stop': v.pause(); try { v.currentTime = 0; } catch (e) {} break;
      case 'seek-forward': try { v.currentTime += 10; } catch (e) {} break;
      case 'seek-back': try { v.currentTime = Math.max(0, v.currentTime - 10); } catch (e) {} break;
      case 'mute': state.muted = true; applyVolume(); break;
      case 'unmute': state.muted = false; applyVolume(); break;
      case 'next': case 'prev': presentationCommand({ cmd: cmd }); break;
      default: log('Unknown media cmd: ' + cmd);
    }
  }
  function applyVolume() {
    [$('mirror-video'), $('media-video')].forEach(function (v) {
      v.volume = state.volume;
      v.muted = state.muted;
    });
    $('mirror-mute').textContent = state.muted ? 'Unmute' : 'Mute';
  }
  function volumeCommand(msg) {
    if (typeof msg.level === 'number') {
      state.volume = Math.min(1, Math.max(0, msg.level));
      state.muted = state.volume === 0;
    } else if (msg.cmd === 'up') { state.volume = Math.min(1, state.volume + 0.1); state.muted = false; }
    else if (msg.cmd === 'down') { state.volume = Math.max(0, state.volume - 0.1); }
    else if (msg.cmd === 'mute') state.muted = true;
    else if (msg.cmd === 'unmute') state.muted = false;
    else if (msg.cmd === 'toggle-mute') state.muted = !state.muted;
    applyVolume();
    toast(state.muted ? 'Muted' : 'Volume ' + Math.round(state.volume * 100) + '%', 1400);
  }
  function playMediaFile(file) {
    var v = $('media-video');
    v.src = file.url;
    v.volume = state.volume; v.muted = state.muted;
    $('media-name').textContent = file.name;
    $('video-empty').hidden = true;
    showView('video');
    try { var pp = v.play(); if (pp && pp.catch) pp.catch(function () { toast('Press play to start'); }); } catch (e) {}
  }

  /* ---------- presentation ---------- */
  function addSlide(kind, url, name) {
    state.slides.push({ kind: kind, url: url, name: name });
    renderSlide();
  }
  function renderSlide() {
    var slide = state.slides[state.slideIndex];
    $('pres-empty').hidden = state.slides.length > 0;
    $('pres-img').hidden = !(slide && slide.kind === 'image');
    $('pres-pdf').hidden = !(slide && slide.kind === 'pdf');
    if (slide && slide.kind === 'image') $('pres-img').src = slide.url;
    if (slide && slide.kind === 'pdf') $('pres-pdf').src = slide.url;
    var presOpen = $('pres-open');
    if (presOpen) {
      presOpen.hidden = !(slide && slide.kind === 'pdf');
      if (slide && slide.kind === 'pdf') presOpen.href = slide.url;
    }
    $('pres-info').textContent = state.slides.length
      ? ((state.slideIndex + 1) + ' / ' + state.slides.length + ' · ' + (slide ? slide.name : ''))
      : '';
  }
  function presentationCommand(msg) {
    var cmd = msg.cmd;
    if (cmd === 'start') { showView('presentation'); state.slideIndex = 0; }
    else if (cmd === 'exit') { showView('home'); return; }
    else if (cmd === 'next') state.slideIndex = Math.min(state.slides.length - 1, state.slideIndex + 1);
    else if (cmd === 'prev') state.slideIndex = Math.max(0, state.slideIndex - 1);
    else if (cmd === 'first') state.slideIndex = 0;
    else if (cmd === 'last') state.slideIndex = Math.max(0, state.slides.length - 1);
    else if (typeof msg.index === 'number') {
      state.slideIndex = Math.min(state.slides.length - 1, Math.max(0, msg.index));
    } else { log('Unknown presentation cmd: ' + cmd); return; }
    if (state.slides.length && state.view !== 'presentation') showView('presentation');
    renderSlide();
  }

  /* ---------- file transfer over data channel ---------- */
  function startTransfer(msg) {
    var max = cfg.maxFileBytes || 100 * 1024 * 1024;
    var size = Number(msg.size) || 0;
    if (size > max) {
      sendDc({ type: 'error', message: 'file too large: ' + size + ' > ' + max });
      toast('File too large for this receiver (' + fmtBytes(size) + ')');
      state.transfer = null;
      return;
    }
    state.transfer = {
      name: String(msg.name || 'file').slice(0, 200),
      mime: String(msg.mime || 'application/octet-stream'),
      size: size,
      parts: [],
      received: 0,
      open: msg.open !== false,
      id: msg.id,
      lastProgressSent: 0
    };
    showTransfer();
    log('Receiving ' + state.transfer.name + ' (' + fmtBytes(size) + ')');
  }
  function onFileChunk(data) {
    var t = state.transfer;
    if (!t) { log('Binary chunk with no transfer ignored'); return; }
    var buf = data instanceof ArrayBuffer ? data : null;
    if (!buf && data && typeof data.arrayBuffer === 'function') {
      data.arrayBuffer().then(onFileChunk);
      return;
    }
    if (!buf) return;
    t.parts.push(buf);
    t.received += buf.byteLength;
    showTransfer();
    var now = Date.now();
    if (now - t.lastProgressSent > 500) {
      t.lastProgressSent = now;
      sendDc({ type: 'file-progress', received: t.received, size: t.size });
    }
  }
  function showTransfer() {
    var t = state.transfer, box = $('transfer');
    if (!t) { box.hidden = true; return; }
    box.hidden = false;
    $('transfer-label').textContent =
      'Receiving ' + t.name + ' · ' + fmtBytes(t.received) +
      (t.size ? ' / ' + fmtBytes(t.size) : '');
    $('transfer-bar').style.width =
      (t.size ? Math.min(100, Math.round(t.received * 100 / t.size)) : 0) + '%';
  }
  function cancelTransfer(silent) {
    if (state.transfer && !silent) log('Transfer cancelled: ' + state.transfer.name);
    state.transfer = null;
    showTransfer();
  }
  function finishTransfer() {
    var t = state.transfer;
    if (!t) { log('file-end with no transfer'); return; }
    state.transfer = null;
    showTransfer();
    var blob = new Blob(t.parts, { type: t.mime });
    t.parts = [];
    if (t.size && blob.size !== t.size) {
      log('Size mismatch: got ' + blob.size + ', expected ' + t.size);
      toast('File may be incomplete (' + fmtBytes(blob.size) + ' of ' + fmtBytes(t.size) + ')');
    }
    var file = addFile(t.name, t.mime, blob);
    sendDc({ type: 'file-received', name: file.name, size: file.size, id: t.id });
    toast('Received ' + file.name);
    if (t.open) openFile(file);
  }
  function addFile(name, mime, blob) {
    var file = {
      id: ++state.fileSeq,
      name: name,
      mime: mime || blob.type || 'application/octet-stream',
      size: blob.size,
      blob: blob,
      url: URL.createObjectURL(blob)
    };
    state.files.unshift(file);
    renderFiles();
    return file;
  }
  function openFile(file) {
    if (/^image\//.test(file.mime)) {
      addSlide('image', file.url, file.name);
      state.slideIndex = state.slides.length - 1;
      renderSlide();
      showView('presentation');
    } else if (file.mime === 'application/pdf') {
      addSlide('pdf', file.url, file.name);
      state.slideIndex = state.slides.length - 1;
      renderSlide();
      showView('presentation');
    } else if (/^(video|audio)\//.test(file.mime)) {
      playMediaFile(file);
    } else {
      showView('files');
    }
  }
  function renderFiles() {
    var list = $('file-list');
    list.innerHTML = '';
    $('files-empty').hidden = state.files.length > 0;
    state.files.forEach(function (file) {
      var row = document.createElement('div');
      row.className = 'file-item';
      var meta = document.createElement('div');
      meta.className = 'meta';
      var name = document.createElement('div');
      name.className = 'name'; name.textContent = file.name;
      var sub = document.createElement('div');
      sub.className = 'muted small';
      sub.textContent = file.mime + ' · ' + fmtBytes(file.size);
      meta.appendChild(name); meta.appendChild(sub);
      var open = document.createElement('button');
      open.className = 'btn small-btn'; open.textContent = 'Open';
      open.onclick = function () { openFile(file); };
      var dl = document.createElement('a');
      dl.className = 'btn small-btn'; dl.textContent = 'Download';
      dl.href = file.url; dl.download = file.name;
      var del = document.createElement('button');
      del.className = 'btn small-btn'; del.textContent = 'Delete';
      del.onclick = function () {
        state.files = state.files.filter(function (f) { return f.id !== file.id; });
        URL.revokeObjectURL(file.url);
        renderFiles();
      };
      row.appendChild(meta); row.appendChild(open); row.appendChild(dl); row.appendChild(del);
      list.appendChild(row);
    });
  }
  function handleLocalFiles(fileList, mode) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    var added = files.map(function (f) { return addFile(f.name, f.type, f); });
    if (mode === 'video') playMediaFile(added[0]);
    else if (mode === 'presentation') {
      added.forEach(function (f) {
        if (/^image\//.test(f.mime)) addSlide('image', f.url, f.name);
        else if (f.mime === 'application/pdf') addSlide('pdf', f.url, f.name);
      });
      state.slideIndex = Math.max(0, state.slides.length - added.length);
      renderSlide();
      showView('presentation');
    } else {
      showView('files');
      toast(added.length + ' file(s) added');
    }
  }


  /* ---------- phone controller mode (same page, opened on the phone) ----------
   * Acts as role=phone: offers WebRTC + "control" data channel, exactly
   * like the APK, so the projector receiver needs no changes. Control,
   * URL/YouTube, presentation and file sending work without the APK.
   * Screen mirroring uses getDisplayMedia where the browser offers it
   * (desktop Chrome); Android Chrome does not, so there the APK is
   * still needed for mirroring only. */
  var ctrl = {
    active: false, ws: null, pc: null, dc: null, pendingIce: [],
    code: '', cursor: { x: 0.5, y: 0.5 }, mirrorStream: null,
    videoSender: null, audioSender: null, scanStream: null, scanning: false
  };
  function ctrlStatus(t) { var el = $('ctrl-status'); if (el) el.textContent = t; }
  function parsePairPayload(text) {
    text = String(text || '').trim();
    if (!text) return null;
    try {
      var o = JSON.parse(text);
      if (o && (o.room || o.code)) return { code: String(o.room || o.code).toUpperCase(), server: o.server || '' };
    } catch (e) {}
    try {
      var u = new URL(text);
      var room = u.searchParams.get('room') || u.searchParams.get('code');
      if (room) return { code: room.toUpperCase(), server: u.searchParams.get('server') || '' };
    } catch (e) {}
    var m = text.toUpperCase().match(/[A-Z0-9]{6}/);
    return m ? { code: m[0], server: '' } : null;
  }
  function enterController(autoCode) {
    ctrl.active = true;
    // Stop acting as receiver so this device does not hold a room.
    state.wsWanted = false;
    clearTimeout(state.wsTimer);
    if (state.ws) { try { state.ws.onclose = null; state.ws.close(); } catch (e) {} state.ws = null; }
    teardownPeer(null);
    showView('controller');
    setStatus('waiting', 'Phone controller');
    if (autoCode) { $('ctrl-code').value = autoCode; ctrlConnect(); }
    updateMirrorNote();
  }
  function exitController() {
    ctrlDisconnect();
    ctrl.active = false;
    state.wsWanted = true;
    showView('home');
    renderPairing();
    var mode = (params.get('mode') || '').toLowerCase();
    if (mode === 'phone' || mode === 'controller') {
      enterController(/^[A-Z0-9]{6}$/.test(roomParam) ? roomParam : null);
    } else {
      connectSignaling();
    }
  }
  function ctrlSendSignal(msg) {
    if (ctrl.ws && ctrl.ws.readyState === 1) ctrl.ws.send(JSON.stringify(msg));
  }
  function ctrlSend(msg) {
    if (ctrl.dc && ctrl.dc.readyState === 'open') {
      try { ctrl.dc.send(JSON.stringify(msg)); return true; } catch (e) {}
    }
    toast('Not connected yet / আগে কানেক্ট করুন');
    return false;
  }
  function ctrlCmd(action, extra) {
    var msg = { type: 'cmd', action: action };
    if (extra) for (var k in extra) msg[k] = extra[k];
    return ctrlSend(msg);
  }
  function ctrlConnect() {
    var parsed = parsePairPayload($('ctrl-code').value);
    if (!parsed || !/^[A-Z0-9]{6}$/.test(parsed.code)) {
      toast('6 অক্ষরের কোড দিন / Enter the 6-character code'); return;
    }
    if (parsed.server) state.server = normalizeServer(parsed.server);
    if (isPlaceholder(state.server)) { toast('Server not set'); return; }
    ctrlDisconnect(true);
    ctrl.code = parsed.code;
    ctrlStatus('Connecting… code ' + ctrl.code);
    var ws = new WebSocket(state.server + '/ws?room=' + encodeURIComponent(ctrl.code) + '&role=phone');
    ctrl.ws = ws;
    ws.onopen = function () { ctrlStatus('Waiting for projector… / প্রজেক্টরের অপেক্ষায়…'); };
    ws.onmessage = function (ev) {
      var msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === 'paired') {
        ctrlStatus('Projector found — connecting…');
        ctrlSendSignal({ type: 'hello', name: 'PhoneView Web Controller', protocol: 1 });
        ctrlStartPeer();
      } else if (msg.type === 'answer') {
        if (ctrl.pc) ctrl.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).then(function () {
          var q = ctrl.pendingIce; ctrl.pendingIce = [];
          q.forEach(function (c) { ctrl.pc.addIceCandidate(c).catch(function () {}); });
        }).catch(function (e) { ctrlStatus('Answer error: ' + e.message); });
      } else if (msg.type === 'ice' && msg.candidate) {
        var cand = { candidate: msg.candidate, sdpMid: msg.sdpMid, sdpMLineIndex: msg.sdpMLineIndex };
        if (ctrl.pc && ctrl.pc.remoteDescription) ctrl.pc.addIceCandidate(cand).catch(function () {});
        else ctrl.pendingIce.push(cand);
      } else if (msg.type === 'peer-left') {
        ctrlStatus('Projector disconnected / প্রজেক্টর ছেড়ে গেছে');
        ctrlTeardownPeer();
      } else if (msg.type === 'error') {
        ctrlStatus('Server: ' + msg.message);
      }
    };
    ws.onerror = function () { ctrlStatus('Connection error — internet/server check করুন'); };
    ws.onclose = function () {
      if (ctrl.ws === ws) ctrl.ws = null;
      $('ctrl-disconnect').hidden = true;
    };
    $('ctrl-disconnect').hidden = false;
  }
  function ctrlStartPeer() {
    ctrlTeardownPeer();
    var pc = new RTCPeerConnection({ iceServers: cfg.iceServers || [] });
    ctrl.pc = pc; ctrl.pendingIce = [];
    var dc = pc.createDataChannel('control');
    ctrl.dc = dc;
    dc.onopen = function () {
      ctrlStatus('✅ Connected / কানেক্ট হয়েছে — এখন কন্ট্রোল করুন');
      $('ctrl-panel').hidden = false;
      ctrlCmd('pointer', { x: ctrl.cursor.x, y: ctrl.cursor.y });
    };
    dc.onclose = function () { $('ctrl-panel').hidden = true; };
    dc.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        if (msg.type === 'file-received') toast('✅ File পৌঁছেছে: ' + msg.name);
        if (msg.type === 'error') toast('Projector: ' + msg.message);
      } catch (e) {}
    };
    // Pre-negotiated senders so mirroring can replaceTrack without renegotiation.
    try { ctrl.videoSender = pc.addTransceiver('video', { direction: 'sendrecv' }).sender; } catch (e) {}
    try { ctrl.audioSender = pc.addTransceiver('audio', { direction: 'sendrecv' }).sender; } catch (e) {}
    pc.onicecandidate = function (ev) {
      if (ev.candidate) ctrlSendSignal({ type: 'ice', candidate: ev.candidate.candidate,
        sdpMid: ev.candidate.sdpMid, sdpMLineIndex: ev.candidate.sdpMLineIndex });
    };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'failed') ctrlStatus('Connection failed — আবার Connect চাপুন');
    };
    pc.createOffer().then(function (offer) { return pc.setLocalDescription(offer); })
      .then(function () { ctrlSendSignal({ type: 'offer', sdp: pc.localDescription.sdp }); })
      .catch(function (e) { ctrlStatus('Offer error: ' + e.message); });
  }
  function ctrlTeardownPeer() {
    ctrlStopMirror(true);
    if (ctrl.dc) { try { ctrl.dc.close(); } catch (e) {} ctrl.dc = null; }
    if (ctrl.pc) { try { ctrl.pc.close(); } catch (e) {} ctrl.pc = null; }
    ctrl.videoSender = null; ctrl.audioSender = null;
    $('ctrl-panel').hidden = true;
  }
  function ctrlDisconnect(silent) {
    ctrlStopScan();
    ctrlTeardownPeer();
    if (ctrl.ws) { try { ctrl.ws.onclose = null; ctrl.ws.close(); } catch (e) {} ctrl.ws = null; }
    $('ctrl-disconnect').hidden = true;
    if (!silent) ctrlStatus('Disconnected');
  }
  function updateMirrorNote() {
    var ok = !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
    $('ctrl-mirror-note').textContent = ok
      ? 'Mirror: এই ব্রাউজার স্ক্রিন শেয়ার সাপোর্ট করে।'
      : 'নোট: Android Chrome ব্রাউজার থেকে পুরো ফোনের স্ক্রিন মিরর করা যায় না — শুধু মিররিংয়ের জন্য APK লাগবে। কন্ট্রোল, YouTube, ফাইল, প্রেজেন্টেশন APK ছাড়াই চলবে।';
    $('ctrl-mirror').disabled = false;
  }
  function ctrlStartMirror() {
    if (!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)) {
      toast('এই ব্রাউজারে মিররিং নেই — APK লাগবে শুধু মিররিংয়ের জন্য');
      updateMirrorNote(); return;
    }
    if (!ctrl.pc || !ctrl.videoSender) { toast('আগে Connect করুন'); return; }
    navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).then(function (stream) {
      ctrl.mirrorStream = stream;
      var vt = stream.getVideoTracks()[0];
      var at = stream.getAudioTracks()[0];
      if (vt) ctrl.videoSender.replaceTrack(vt).catch(function (e) { toast('Mirror: ' + e.message); });
      if (at && ctrl.audioSender) ctrl.audioSender.replaceTrack(at).catch(function () {});
      if (vt) vt.onended = function () { ctrlStopMirror(); };
      $('ctrl-mirror').hidden = true; $('ctrl-mirror-stop').hidden = false;
      toast('🪞 Mirroring চলছে');
    }).catch(function (e) { toast('Mirror cancelled: ' + e.message); });
  }
  function ctrlStopMirror(silent) {
    if (ctrl.mirrorStream) {
      ctrl.mirrorStream.getTracks().forEach(function (t) { t.stop(); });
      ctrl.mirrorStream = null;
    }
    if (ctrl.videoSender) ctrl.videoSender.replaceTrack(null).catch(function () {});
    if (ctrl.audioSender) ctrl.audioSender.replaceTrack(null).catch(function () {});
    var a = $('ctrl-mirror'), b = $('ctrl-mirror-stop');
    if (a) a.hidden = false; if (b) b.hidden = true;
    if (!silent) toast('Mirroring বন্ধ');
  }
  function ctrlSendFile(file) {
    if (!file || !ctrl.dc || ctrl.dc.readyState !== 'open') { toast('আগে Connect করুন'); return; }
    var max = cfg.maxFileBytes || 100 * 1024 * 1024;
    if (file.size > max) { toast('File too large'); return; }
    ctrlSend({ type: 'file-start', name: file.name, mime: file.type || 'application/octet-stream',
               size: file.size, open: true, id: Date.now() });
    var CHUNK = 16384, offset = 0;
    ctrlStatus('Sending ' + file.name + '…');
    function next() {
      if (offset >= file.size) {
        ctrlSend({ type: 'file-end' });
        ctrlStatus('✅ Connected — file পাঠানো শেষ');
        return;
      }
      if (ctrl.dc.bufferedAmount > 1024 * 1024) { setTimeout(next, 60); return; }
      file.slice(offset, offset + CHUNK).arrayBuffer().then(function (buf) {
        try { ctrl.dc.send(buf); } catch (e) { toast('Send failed: ' + e.message); return; }
        offset += buf.byteLength;
        ctrlStatus('Sending ' + file.name + ' · ' + Math.round(offset * 100 / file.size) + '%');
        next();
      });
    }
    next();
  }
  function ctrlStopScan() {
    ctrl.scanning = false;
    if (ctrl.scanStream) { ctrl.scanStream.getTracks().forEach(function (t) { t.stop(); }); ctrl.scanStream = null; }
    var v = $('ctrl-scan-video'); if (v) { v.hidden = true; v.srcObject = null; }
  }
  function ctrlScan() {
    if (!('BarcodeDetector' in window) || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('এই ব্রাউজারে QR স্ক্যান নেই — কোডটা লিখে Connect করুন, বা ফোনের ক্যামেরা দিয়ে প্রজেক্টরের QR স্ক্যান করুন');
      return;
    }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then(function (stream) {
      ctrl.scanStream = stream; ctrl.scanning = true;
      var v = $('ctrl-scan-video');
      v.srcObject = stream; v.hidden = false; safePlay(v);
      var detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      (function tick() {
        if (!ctrl.scanning) return;
        detector.detect(v).then(function (codes) {
          if (codes && codes.length) {
            var parsed = parsePairPayload(codes[0].rawValue);
            ctrlStopScan();
            if (parsed) {
              $('ctrl-code').value = parsed.code;
              if (parsed.server) state.server = normalizeServer(parsed.server);
              ctrlConnect();
              return;
            }
            toast('QR বোঝা যায়নি — কোড লিখুন');
          }
          setTimeout(tick, 250);
        }).catch(function () { setTimeout(tick, 400); });
      })();
    }).catch(function (e) { toast('Camera: ' + e.message); });
  }
  function initController() {
    $('btn-controller-mode').addEventListener('click', function () { enterController(); });
    $('ctrl-back-receiver').addEventListener('click', exitController);
    $('ctrl-connect').addEventListener('click', ctrlConnect);
    $('ctrl-disconnect').addEventListener('click', function () { ctrlDisconnect(); });
    $('ctrl-scan').addEventListener('click', ctrlScan);
    $('ctrl-code').addEventListener('keydown', function (ev) { if (ev.key === 'Enter') ctrlConnect(); });
    Array.prototype.forEach.call(document.querySelectorAll('[data-ctrl]'), function (btn) {
      btn.addEventListener('click', function () {
        var a = btn.getAttribute('data-ctrl');
        if (a === 'click' || a === 'rightclick') ctrlCmd(a, { x: ctrl.cursor.x, y: ctrl.cursor.y });
        else if (a === 'scroll-up') ctrlCmd('scroll', { dx: 0, dy: -420 });
        else if (a === 'scroll-down') ctrlCmd('scroll', { dx: 0, dy: 420 });
        else ctrlCmd(a);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-key]'), function (btn) {
      btn.addEventListener('click', function () { ctrlCmd('key', { key: btn.getAttribute('data-key') }); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-media]'), function (btn) {
      btn.addEventListener('click', function () { ctrlCmd('media', { cmd: btn.getAttribute('data-media') }); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-vol]'), function (btn) {
      btn.addEventListener('click', function () { ctrlCmd('volume', { cmd: btn.getAttribute('data-vol') }); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-pres]'), function (btn) {
      btn.addEventListener('click', function () { ctrlCmd('presentation', { cmd: btn.getAttribute('data-pres') }); });
    });
    $('ctrl-send-text').addEventListener('click', function () {
      var t = $('ctrl-text').value;
      if (t) { ctrlCmd('text', { text: t }); $('ctrl-text').value = ''; }
    });
    $('ctrl-text').addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') $('ctrl-send-text').click();
    });
    $('ctrl-open-url').addEventListener('click', function () {
      var u = $('ctrl-url').value.trim();
      if (u) ctrlCmd(/youtube\.com|youtu\.be/i.test(u) ? 'youtube' : 'open-url', { url: u });
    });
    $('ctrl-open-yt').addEventListener('click', function () {
      var u = $('ctrl-url').value.trim();
      ctrlCmd('youtube', { url: u || 'https://www.youtube.com/' });
    });
    $('ctrl-file').addEventListener('change', function () {
      if (this.files && this.files[0]) ctrlSendFile(this.files[0]);
      this.value = '';
    });
    $('ctrl-mirror').addEventListener('click', ctrlStartMirror);
    $('ctrl-mirror-stop').addEventListener('click', function () { ctrlStopMirror(); });

    var pad = $('ctrl-touchpad'), last = null, downAt = 0, moved = 0, pointers = {};
    var lastSend = 0;
    function padPos(ev) { return { x: ev.clientX, y: ev.clientY }; }
    pad.addEventListener('pointerdown', function (ev) {
      pad.setPointerCapture(ev.pointerId);
      pointers[ev.pointerId] = padPos(ev);
      last = padPos(ev); downAt = Date.now(); moved = 0;
      ev.preventDefault();
    });
    pad.addEventListener('pointermove', function (ev) {
      if (!pointers[ev.pointerId] || !last) return;
      var p = padPos(ev), count = Object.keys(pointers).length;
      var dx = p.x - last.x, dy = p.y - last.y;
      pointers[ev.pointerId] = p; last = p;
      moved += Math.abs(dx) + Math.abs(dy);
      if (count >= 2) {
        if (Math.abs(dy) > 2) ctrlCmd('scroll', { dx: 0, dy: Math.round(dy * 3) });
        return;
      }
      ctrl.cursor.x = Math.min(1, Math.max(0, ctrl.cursor.x + dx / pad.clientWidth * 1.4));
      ctrl.cursor.y = Math.min(1, Math.max(0, ctrl.cursor.y + dy / pad.clientHeight * 1.4));
      var now = Date.now();
      if (now - lastSend > 30) {
        lastSend = now;
        if (ctrl.dc && ctrl.dc.readyState === 'open') {
          try { ctrl.dc.send(JSON.stringify({ type: 'cmd', action: 'pointer', x: ctrl.cursor.x, y: ctrl.cursor.y })); } catch (e) {}
        }
      }
      ev.preventDefault();
    });
    function padUp(ev) {
      delete pointers[ev.pointerId];
      if (Object.keys(pointers).length === 0) {
        if (Date.now() - downAt < 300 && moved < 12) {
          ctrlCmd('click', { x: ctrl.cursor.x, y: ctrl.cursor.y });
        }
        last = null;
      }
    }
    pad.addEventListener('pointerup', padUp);
    pad.addEventListener('pointercancel', padUp);
  }

  /* ---------- wiring UI ---------- */
  function init() {
    var params = new URLSearchParams(window.location.search);
    var savedTheme = read('phoneview-theme');
    if (savedTheme) applyTheme(savedTheme);
    else if (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches) applyTheme('light');
    else applyTheme('dark');

    state.server = normalizeServer(params.get('server') || read('phoneview-server') || cfg.signalingServer);
    var roomParam = (params.get('room') || '').toUpperCase();
    state.room = /^[A-Z0-9]{6}$/.test(roomParam) ? roomParam : newRoomCode();
    $('set-server').value = state.server;

    Array.prototype.forEach.call(document.querySelectorAll('.tile'), function (tile) {
      tile.addEventListener('click', function () { openTile(tile.getAttribute('data-view')); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-goto]'), function (btn) {
      btn.addEventListener('click', function () { showView(btn.getAttribute('data-goto')); });
    });
    $('btn-theme').addEventListener('click', toggleTheme);
    $('set-theme').addEventListener('click', toggleTheme);
    $('btn-fullscreen').addEventListener('click', function () { setFullscreen(!document.fullscreenElement); });
    $('set-fullscreen').addEventListener('click', function () { setFullscreen(true); });
    $('btn-home').addEventListener('click', function () { showView('home'); });

    $('browser-form').addEventListener('submit', function (ev) {
      ev.preventDefault(); openUrl($('browser-url').value);
    });
    $('browser-newtab').addEventListener('click', function () {
      var url = normalizeUrl($('browser-url').value) || state.browserUrl;
      if (url) window.open(url, '_blank');
    });
    $('youtube-form').addEventListener('submit', function (ev) {
      ev.preventDefault(); openYoutube($('youtube-url').value);
    });

    $('mirror-mute').addEventListener('click', function () {
      volumeCommand({ cmd: 'toggle-mute' });
    });
    $('mirror-fit').addEventListener('click', function () {
      var v = $('mirror-video');
      v.classList.toggle('cover');
      this.textContent = 'Fit: ' + (v.classList.contains('cover') ? 'fill' : 'contain');
    });
    $('mirror-video').addEventListener('loadedmetadata', updateMirrorInfo);
    $('mirror-video').addEventListener('resize', updateMirrorInfo);

    $('pres-prev').addEventListener('click', function () { presentationCommand({ cmd: 'prev' }); });
    $('pres-next').addEventListener('click', function () { presentationCommand({ cmd: 'next' }); });

    [['video-file', 'video'], ['video-file-2', 'video'],
     ['pres-file', 'presentation'], ['pres-file-2', 'presentation'],
     ['files-file', 'files']].forEach(function (pair) {
      $(pair[0]).addEventListener('change', function () {
        handleLocalFiles(this.files, pair[1]);
        this.value = '';
      });
    });

    $('set-server-save').addEventListener('click', function () {
      state.server = normalizeServer($('set-server').value);
      store('phoneview-server', state.server);
      state.wsRetryMs = 1000;
      renderPairing();
      connectSignaling();
      toast('Server saved');
    });
    $('set-new-code').addEventListener('click', function () {
      state.room = newRoomCode();
      state.paired = false; state.peerName = '';
      teardownPeer(null);
      renderPairing();
      connectSignaling();
      showView('home');
      toast('New pairing code: ' + state.room);
    });
    $('set-disconnect').addEventListener('click', function () {
      teardownPeer('Disconnected');
      state.paired = false; state.peerName = '';
      showView('home');
      renderPairing();
    });

    document.addEventListener('keydown', function (ev) {
      var active = document.activeElement;
      var typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
      if (typing) return;
      if (ev.key === 'Escape') doBack();
      else if (ev.key.indexOf('Arrow') === 0) {
        if (state.view === 'presentation' && (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft')) {
          presentationCommand({ cmd: ev.key === 'ArrowRight' ? 'next' : 'prev' });
        } else moveFocus(ev.key);
        ev.preventDefault();
      } else if (ev.key === ' ' && state.view !== 'home') {
        mediaCommand('toggle'); ev.preventDefault();
      }
    });
    window.addEventListener('message', function (ev) {
      // YouTube embed state (enablejsapi=1): playerState 1=playing, 2=paused.
      try {
        var data = typeof ev.data === 'string' ? JSON.parse(ev.data) : ev.data;
        if (data && data.info && typeof data.info.playerState === 'number') {
          state.ytPlaying = data.info.playerState === 1;
        }
      } catch (e) {}
    });
    document.addEventListener('mousemove', function (ev) {
      moveCursor(ev.clientX / window.innerWidth, ev.clientY / window.innerHeight);
    });

    initController();
    renderPairing();
    renderSlide();
    renderFiles();
    applyVolume();
    log('Receiver ready. Code ' + state.room);
    if (!window.RTCPeerConnection) {
      toast('This browser does not support WebRTC - mirroring will not work');
      log('RTCPeerConnection missing');
    }
    var mode = (params.get('mode') || '').toLowerCase();
    if (mode === 'phone' || mode === 'controller') {
      enterController(/^[A-Z0-9]{6}$/.test(roomParam) ? roomParam : null);
    } else {
      connectSignaling();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
