(() => {
  "use strict";
  // Only a preloaded in-page test harness can override this endpoint.
  const SERVER_URLS = { vercel: "wss://sockets-korzecs-projects.vercel.app/ws", dwa: "wss://gra.w.korzec-it.pl/ws" };
  const GAME = "mikro-sprint";
  const HOST = "mikro-sprint-server";
  const PROBE_MS = 4000, ACK_TIMEOUT_MS = 14000, SNAPSHOT_TIMEOUT_MS = 9000;
  const $ = id => document.getElementById(id);
  const serverSetting = $("sockets-server");
  const transportSetting = $("sockets-transport");
  const snapshotSetting = $("snapshot-frequency");
  if (snapshotSetting?.options && snapshotSetting.options.length === 0) {
    for (let hz = 1; hz <= 60; hz++) snapshotSetting.add(new Option(`${hz} Hz`, String(hz)));
  }
  let selectedServer = "dwa";
  // Only an explicit opt-in in this page session selects Vercel.
  try { localStorage.removeItem("sockets-server"); } catch {}
  try { if (sessionStorage.getItem("sockets-server") === "vercel") selectedServer = "vercel"; } catch {}
  if (serverSetting) serverSetting.value = selectedServer;
  let selectedTransport = "websocket";
  try {
    localStorage.removeItem("sockets-transport");
    if (sessionStorage.getItem("sockets-transport") === "webrtc-udp") selectedTransport = "webrtc-udp";
  } catch {}
  if (transportSetting) transportSetting.value = selectedTransport;
  let selectedSnapshotHz = 30;
  try {
    const savedHz = Number(sessionStorage.getItem("snapshot-frequency"));
    if (Number.isInteger(savedHz) && savedHz >= 1 && savedHz <= 60) selectedSnapshotHz = savedHz;
  } catch {}
  if (snapshotSetting) snapshotSetting.value = String(selectedSnapshotHz);
  snapshotSetting?.addEventListener("change", () => {
    const hz = Number(snapshotSetting.value);
    selectedSnapshotHz = Number.isInteger(hz) && hz >= 1 && hz <= 60 ? hz : 30;
    snapshotSetting.value = String(selectedSnapshotHz);
    try { sessionStorage.setItem("snapshot-frequency", String(selectedSnapshotHz)); } catch {}
  });
  function syncTransportControl(server = selectedServer) {
    const udpOption = transportSetting?.querySelector?.('option[value="webrtc-udp"]');
    const supported = server === "dwa" && typeof window.RTCPeerConnection === "function";
    if (udpOption) udpOption.disabled = !supported;
    if (!supported && selectedTransport === "webrtc-udp") {
      selectedTransport = "websocket";
      if (transportSetting) transportSetting.value = selectedTransport;
      try { sessionStorage.removeItem("sockets-transport"); } catch {}
    }
  }
  syncTransportControl();
  transportSetting?.addEventListener("change", () => {
    selectedTransport = transportSetting.value === "webrtc-udp" ? "webrtc-udp" : "websocket";
    try {
      if (selectedTransport === "webrtc-udp") sessionStorage.setItem("sockets-transport", selectedTransport);
      else sessionStorage.removeItem("sockets-transport");
    } catch {}
  });
  serverSetting?.addEventListener("change", () => {
    selectedServer = serverSetting.value === "vercel" ? "vercel" : "dwa";
    try {
      if (selectedServer === "vercel") sessionStorage.setItem("sockets-server", "vercel");
      else sessionStorage.removeItem("sockets-server");
    } catch {}
    syncTransportControl();
  });
  function serverUrl(server = selectedServer) {
    if (typeof window.__MIKRO_SPRINT_WS_URL__ === "string") return window.__MIKRO_SPRINT_WS_URL__;
    return SERVER_URLS[server];
  }

  // Full invite links identify the room's server: omitted means DWA.
  // Bare room codes keep using the manually selected server.
  function inviteServer(value) {
    let hash = value.trim();
    try {
      if (/^https?:\/\//i.test(hash)) hash = new URL(hash).hash;
      if (hash.startsWith("#")) {
        const params = new URLSearchParams(hash.slice(1));
        if (params.has("room")) return params.get("server") === "vercel" ? "vercel" : "dwa";
      }
    } catch {}
    return selectedServer;
  }

  function roomLink(key, server) {
    return location.href.split("#")[0] + "#room=" + encodeURIComponent(key) +
      (server === "vercel" ? "&server=vercel" : "");
  }

  function parseRoom(value) {
    let token = value.trim();
    try {
      if (/^https?:\/\//i.test(token)) token = new URL(token).hash;
      if (token.startsWith("#")) token = new URLSearchParams(token.slice(1)).get("room") || "";
    } catch { return ""; }
    if (/^[a-z]{6}$/i.test(token)) return token.toUpperCase();
    return /^[A-Za-z0-9_-]{16,256}$/.test(token) ? token : "";
  }
  function generateRoom() {
    // Six letters, matching the invite UX of Nocny Kurs. Rejection sampling
    // prevents bias when mapping cryptographic random bytes onto A-Z.
    let token = "";
    while (token.length < 6) {
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      for (const byte of bytes) {
        if (byte < 234) token += String.fromCharCode(65 + byte % 26);
        if (token.length === 6) break;
      }
    }
    return token;
  }
  const serverKey = token => /^[A-Z]{6}$/.test(token) ? "mikro-sprint-room-v1-" + token : token;
  const sessionId = Array.from(crypto.getRandomValues(new Uint8Array(18)),
    byte => byte.toString(16).padStart(2, "0")).join("");

  function create(callbacks) {
    let active = false, ready = false, socket = null, peerId = null, playerId = null;
    let key = "", track = "pool", botCount = 3, epoch = 0, attempt = 0, seqProbe = 0, confirmedProbe = 0;
    let sessionServerUrl = null, roomServer = null;
    let closed = false, reconnectTimer = null, connectTimer = null, healthTimer = null;
    let lastAck = 0, lastSnapshot = 0, statusText = "";
    let compact = false;
    let udpDisabledForSession = false, udpFallbackPending = false;
    const wireReceiver = window.GameWire?.receiver();
    const wireInput = window.GameWire?.inputSender((data, binary) => send(binary ? data : { type: "data", payload: data }));
    const udpTransport = window.GameUdpSnapshots?.create({
      receiver: wireReceiver,
      send: packet => send(packet),
      onFrame(frame, data) {
        window.GamePerformanceNetwork?.transfer?.('inbound', data);
        if (ready && frame.stream === 0) {
          lastSnapshot = performance.now();
          callbacks.onSnapshot?.(frame.state);
        }
      },
      onFallback() {
        udpDisabledForSession = true;
        udpFallbackPending = true;
        statusMessage("UDP niedostępne — powrót do WebSocket");
      }
    });
    const roomPanel = $("online-room");
    const roomCode = $("online-room-code");
    const status = $("online-status");
    const overlay = $("overlay");
    const createButton = $("online-create");
    const joinButton = $("online-join");
    const joinInput = $("online-key");
    const joinControls = $("online-start-controls");

    const t = message => window.MikroSprintLocale?.t(message) ?? message;
    const write = (node, message, property = "textContent") => {
      if (window.MikroSprintLocale) window.MikroSprintLocale.write(node, message, {}, property);
      else node[property] = message;
    };
    function statusMessage(message) {
      statusText = message;
      write(status, message);
      status.hidden = !message;
      callbacks.onStatus?.(message);
    }
    const send = packet => {
      if (socket?.readyState === WebSocket.OPEN) {
        const data = packet instanceof Uint8Array ? packet : JSON.stringify(packet);
        window.GamePerformanceNetwork?.transfer?.('outbound', data);
        socket.send(data);
      }
    };
    function stopTimers() {
      if (connectTimer !== null) clearTimeout(connectTimer);
      if (healthTimer !== null) clearInterval(healthTimer);
      connectTimer = healthTimer = null;
    }
    function closeSocket() {
      window.GamePerformanceNetwork?.reset(active);
      compact = false;
      udpTransport?.close();
      wireReceiver?.reset();
      wireInput?.reset();
      epoch++;
      stopTimers();
      const old = socket;
      socket = null;
      if (old) try { old.close(1000); } catch {}
    }
    function disconnect(reason, retry = true) {
      if (!active || closed) return;
      if (!retry) {
        closeSocket();
        ready = false;
        statusMessage(reason);
        callbacks.onLost?.(reason);
        return;
      }
      if (reconnectTimer !== null) return;
      ready = false;
      peerId = playerId = null;
      callbacks.onLost?.(reason);
      closeSocket();
      statusMessage(reason + " — ponawianie połączenia");
      const delay = Math.min(10000, 500 * 2 ** Math.min(attempt++, 5));
      reconnectTimer = setTimeout(() => { reconnectTimer = null; open(); }, delay);
    }
    function startHealth() {
      lastAck = lastSnapshot = performance.now();
      if (healthTimer !== null) clearInterval(healthTimer);
      const currentEpoch = epoch;
      const probe = () => {
        if (currentEpoch !== epoch || !active || closed || !peerId) return;
        const now = performance.now();
        if (ready && now - lastSnapshot > SNAPSHOT_TIMEOUT_MS) {
          if (udpTransport?.active) {
            udpTransport.fallback("snapshot_timeout");
            return;
          }
          disconnect("Utracono kontakt z serwerem");
          return;
        }
        if (now - lastAck > ACK_TIMEOUT_MS) {
          disconnect("Utracono kontakt z serwerem");
          return;
        }
        const nonce = ++seqProbe;
        window.GamePerformanceNetwork?.sent(nonce);
        send({ type: "probe", nonce });
      };
      healthTimer = setInterval(probe, PROBE_MS);
      probe();
    }
    function receive(event) {
      window.GamePerformanceNetwork?.transfer?.('inbound', event.data);
      let packet;
      try {
        if (typeof event.data === 'string') packet = JSON.parse(event.data);
        else if (compact && ready && wireReceiver) {
          const frame = wireReceiver.receive(event.data);
          if (!frame || frame.stream !== 0) return;
          packet = { type: 'data', from: HOST, payload: { kind: 'snapshot', state: frame.state } };
        } else return;
      } catch { return; }
      if (!packet || typeof packet !== "object") return;
      if (["rtc_answer", "rtc_candidate", "rtc_fallback"].includes(packet.type)) {
        udpTransport?.handle(packet);
        return;
      }
      if (packet.type === "probe_ack") {
        if (Number.isSafeInteger(packet.nonce) && packet.nonce > confirmedProbe &&
            packet.nonce <= seqProbe) {
          confirmedProbe = packet.nonce;
          lastAck = performance.now();
          window.GamePerformanceNetwork?.ack(packet.nonce, packet.serverVersion, packet.transfer, packet.connectedClients);
        }
        return;
      }
      if (packet.type === "error") {
        if (["invalid_game", "invalid_join", "host_already_connected"].includes(packet.code)) {
          disconnect("Serwer nie obsługuje jeszcze tego pokoju (" + packet.code + ")", false);
        } else disconnect("Serwer: " + String(packet.code || "błąd"));
        return;
      }
      if (packet.type === "joined") {
        if (typeof packet.peerId !== "string") return;
        if (packet.hostPeerId && packet.hostPeerId !== HOST) {
          disconnect("Pokój nie działa na serwerze dedykowanym", false);
          return;
        }
        peerId = packet.peerId;
        compact = Boolean(wireReceiver && packet.wire === window.GameWire.VERSION);
        window.GamePerformanceNetwork?.joined(packet.serverVersion, packet.connectedClients);
        if (connectTimer !== null) clearTimeout(connectTimer);
        connectTimer = null;
        statusMessage("Oczekiwanie na autorytatywny stan wyścigu");
        if (selectedTransport === "webrtc-udp" && roomServer === "dwa" && !udpDisabledForSession) {
          if (packet.transport === "webrtc-udp" && udpTransport) {
            void udpTransport.start(() => current === epoch && !closed);
          } else {
            udpDisabledForSession = true;
            udpFallbackPending = true;
            statusMessage("UDP niedostępne — powrót do WebSocket");
          }
        }
        startHealth();
        return;
      }
      if (packet.type === "peer_joined") {
        if (typeof packet.peerId === "string" && packet.peerId !== peerId)
          callbacks.onPeerJoined?.(packet.peerId);
        return;
      }
      if (packet.type !== "data" || packet.from !== HOST || !packet.payload) return;
      const payload = packet.payload;
      if (payload.kind === "welcome" && payload.to === peerId &&
          Number.isInteger(payload.playerId) && payload.playerId >= 1 && payload.playerId <= 20) {
        playerId = payload.playerId;
        ready = true;
        attempt = 0;
        lastSnapshot = performance.now();
        statusMessage("");
        if (udpFallbackPending) statusMessage("UDP niedostępne — powrót do WebSocket");
        callbacks.onWelcome?.(playerId);
      } else if (payload.kind === "snapshot" && ready && payload.state) {
        lastSnapshot = performance.now();
        callbacks.onSnapshot?.(payload.state);
      } else if (payload.kind === "pong" && ready && payload.to === peerId &&
                 Number.isFinite(payload.sentAt)) {
        callbacks.onLatency?.(performance.now() - payload.sentAt);
      }
    }
    function open() {
      if (!active || closed) return;
      window.GamePerformanceNetwork?.reset(true);
      const current = ++epoch;
      statusMessage(attempt ? "Ponowne łączenie…" : "Łączenie z serwerem…");
      connectTimer = setTimeout(() => {
        if (current === epoch && !peerId) disconnect("Przekroczono czas połączenia");
      }, 12000);
      try {
        const ws = new WebSocket(sessionServerUrl || serverUrl());
        socket = ws;
        ws.binaryType = 'arraybuffer';
        ws.addEventListener("open", () => {
          if (current !== epoch) return;
          const requestUdp = selectedTransport === "webrtc-udp" && roomServer === "dwa" &&
            !udpDisabledForSession && Boolean(wireReceiver);
          send({ type: "join", game: GAME, key: serverKey(key), role: "dedicated",
            track, botCount, sessionId, ...(wireReceiver ? { wire: window.GameWire.VERSION } : {}),
            snapshotHz: selectedSnapshotHz,
            ...(requestUdp ? { transport: "webrtc-udp" } : {}) });
        });
        ws.addEventListener("message", event => {
          if (current === epoch) receive(event);
        });
        ws.addEventListener("error", () => {
          if (current === epoch) disconnect("Połączenie WebSocket przerwane");
        });
        ws.addEventListener("close", event => {
          if (current !== epoch) return;
          if (event.code === 4002) disconnect("Pokój zamknięty — brak aktywnych klientów");
          else disconnect("Serwer rozłączył połączenie");
        });
      } catch {
        if (current === epoch) disconnect("Nie można otworzyć WebSocket");
      }
    }
    function join(token, server = selectedServer) {
      if (active) return;
      active = true;
      roomServer = server;
      sessionServerUrl = serverUrl(roomServer);
      if (serverSetting) serverSetting.value = roomServer;
      syncTransportControl(roomServer);
      key = token;
      track = document.querySelector('input[name="track"]:checked')?.value === "bath" ? "bath" : "pool";
      botCount = Math.max(0, Math.min(7, Number($("bots")?.value) || 0));
      const url = roomLink(key, roomServer);
      history.replaceState(null, "", url);
      roomPanel.hidden = false;
      roomCode.textContent = key;
      joinControls.hidden = true;
      createButton.hidden = true;
      $("start").hidden = true;
      overlay.classList.remove("hidden");
      statusMessage("Łączenie…");
      callbacks.onConnecting?.();
      open();
    }
    function leave() {
      closed = true;
      active = ready = false;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      closeSocket();
      // Changing only the hash does not reload the game; reset the local race UI too.
      history.replaceState(null, "", location.href.split("#")[0]);
      location.reload();
    }
    createButton.addEventListener("click", () => {
      try { join(generateRoom()); }
      catch { statusMessage("Nie można utworzyć bezpiecznego kodu pokoju"); }
    });
    joinButton.addEventListener("click", () => {
      const token = parseRoom(joinInput.value);
      if (!token) {
        joinInput.setCustomValidity(t("Wpisz sześć liter lub pełny link do pokoju."));
        joinInput.reportValidity();
        return;
      }
      joinInput.setCustomValidity("");
      join(token, inviteServer(joinInput.value));
    });
    joinInput.addEventListener("input", () => joinInput.setCustomValidity(""));
    joinInput.addEventListener("keydown", event => {
      if (event.key === "Enter") { event.preventDefault(); joinButton.click(); }
    });
    const copyButton = $("online-copy");
    copyButton.addEventListener("click", async () => {
      const url = roomLink(key, roomServer);
      try {
        await navigator.clipboard.writeText(url);
        statusMessage("Skopiowano link zaproszenia");
        copyButton.classList.add("is-copied");
        write(copyButton, "Skopiowano link zaproszenia", "title");
        setTimeout(() => {
          copyButton.classList.remove("is-copied");
          write(copyButton, "Skopiuj link zaproszenia", "title");
        }, 1800);
      } catch {
        statusMessage("Link do skopiowania: " + url);
      }
    });
    $("online-leave").addEventListener("click", leave);
    const supplied = new URLSearchParams(location.hash.replace(/^#/, "")).get("room");
    if (supplied) {
      const token = parseRoom(supplied);
      if (token) join(token, inviteServer(location.hash));
      else statusMessage("Nieprawidłowy link zaproszenia");
    }
    return {
      get active() { return active; },
      get ready() { return ready; },
      get playerId() { return playerId; },
      get status() { return statusText; },
      sendInput(input) {
        if (!ready) return true;
        const payload = { kind: "input", ...input };
        if (wireInput) return wireInput.send(payload, performance.now(), compact);
        send({ type: "data", payload });
        return true;
      },
      sendPing(time) { if (ready) send({ type: "data", payload: { kind: "ping", sentAt: time } }); }
    };
  }
  window.MikroSprintMultiplayer = { create, parseRoom };
})();
