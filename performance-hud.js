(() => {
  const SAMPLE_MAX_AGE_MS = 12_000;
  let online = false;
  let version = '';
  let clientCount = null;
  let pending = null;
  let ping = null;
  let jitter = null;
  let lastSampleAt = null;
  const RATE_WINDOW_MS = 5000;
  const CHART_WINDOW_MS = 30_000;
  let rateStartedAt = null, transferSamples = [], rxRate = null, txRate = null;
  let rateHistory = [], lastRateHistorySample = null;
  let sessionUploadBytes = 0, sessionDownloadBytes = 0;
  let lastSocketUploadBytes = 0, lastSocketDownloadBytes = 0, socketTransferAvailable = false;
  function resetTransfer() {
    rateStartedAt = null;
    transferSamples = [];
    rateHistory = [];
    lastRateHistorySample = null;
    rxRate = txRate = null;
  }

  function resetSocketTransfer(clearSession = false) {
    lastSocketUploadBytes = lastSocketDownloadBytes = 0;
    socketTransferAvailable = false;
    if (clearSession) sessionUploadBytes = sessionDownloadBytes = 0;
  }

  function clearSamples() {
    pending = ping = jitter = lastSampleAt = null;
  }

  function setServerDetails(serverVersion, connectedClients) {
    if (typeof serverVersion === 'string' && /^[A-Za-z0-9._+-]{1,128}$/.test(serverVersion)) version = serverVersion;
    clientCount = Number.isSafeInteger(connectedClients) && connectedClients >= 0 ? connectedClients : null;
  }

  // Reuse the existing transport health probes; no extra WebSocket traffic.
  window.GamePerformanceNetwork = {
    reset(isOnline = false) {
      online = isOnline;
      version = '';
      clientCount = null;
      clearSamples();
      resetTransfer();
      resetSocketTransfer(!isOnline);
    },
    joined(serverVersion, connectedClients) {
      this.reset(true);
      setServerDetails(serverVersion, connectedClients);
    },
    sent(nonce) {
      if (online && !document.hidden) pending = { nonce, at: performance.now() };
    },
    ack(nonce, serverVersion, transfer, connectedClients) {
      if (!online) return;
      setServerDetails(serverVersion, connectedClients);
      this.socketTransfer(transfer);
      if (!pending || nonce !== pending.nonce) return;
      const now = performance.now();
      const rtt = now - pending.at;
      pending = null;
      if (document.hidden || rtt < 0 || rtt > SAMPLE_MAX_AGE_MS) return;
      if (lastSampleAt !== null && now - lastSampleAt > SAMPLE_MAX_AGE_MS) clearSamples();
      if (ping !== null) {
        const variation = Math.abs(rtt - ping);
        jitter = jitter === null ? variation : jitter + (variation - jitter) / 8;
      }
      ping = rtt;
      lastSampleAt = now;
    },
    socketTransfer(transfer) {
      if (!online || !transfer) return;
      const upload = transfer.uploadBytes, download = transfer.downloadBytes;
      if (!Number.isSafeInteger(upload) || upload < 0 ||
          !Number.isSafeInteger(download) || download < 0) return;
      sessionUploadBytes += upload >= lastSocketUploadBytes ? upload - lastSocketUploadBytes : upload;
      sessionDownloadBytes += download >= lastSocketDownloadBytes ? download - lastSocketDownloadBytes : download;
      lastSocketUploadBytes = upload;
      lastSocketDownloadBytes = download;
      socketTransferAvailable = true;
    },
    transfer(direction, data) {
      if (!online) return;
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data).byteLength : data?.byteLength;
      if (!Number.isFinite(bytes)) return;
      const now = performance.now();
      if (rateStartedAt === null) rateStartedAt = now;
      if (direction === 'inbound') transferSamples.push({ at: now, rx: bytes, tx: 0 });
      else if (direction === 'outbound') transferSamples.push({ at: now, rx: 0, tx: bytes });
    },
    rates() {
      const now = performance.now();
      const oldest = now - RATE_WINDOW_MS;
      while (transferSamples.length && transferSamples[0].at < oldest) transferSamples.shift();
      if (rateStartedAt !== null) {
        let received = 0, sent = 0;
        for (const sample of transferSamples) {
          received += sample.rx;
          sent += sample.tx;
        }
        const seconds = RATE_WINDOW_MS / 1000;
        rxRate = received / seconds;
        txRate = sent / seconds;
      }
      return { rx: rxRate, tx: txRate };
    },
    snapshot() {
      if (lastSampleAt !== null && performance.now() - lastSampleAt > SAMPLE_MAX_AGE_MS) clearSamples();
      return {
        online, version, ping, jitter, clientCount,
        socketTransferAvailable,
        uploadBytes: sessionUploadBytes,
        downloadBytes: sessionDownloadBytes
      };
    }
  };

  document.addEventListener('visibilitychange', () => { clearSamples(); resetTransfer(); });

  window.createGamePerformanceHud = container => {
    const hud = document.createElement('div');
    hud.className = 'performance-hud';
    hud.setAttribute('aria-label', 'Game performance / Wydajność gry');
    const rendering = document.createElement('div');
    rendering.textContent = 'FPS — · FRAME — ms · RENDER — ms';
    const network = document.createElement('div');
    const transfer = document.createElement('div');
    const sessionTransfer = document.createElement('div');
    const chart = document.createElement('canvas');
    chart.className = 'performance-hud-chart';
    chart.width = 180;
    chart.height = 34;
    chart.setAttribute('aria-label', 'Network RX/TX rates over the last 30 seconds');
    chart.title = 'RX/TX KB/s · last 30 seconds';
    sessionTransfer.hidden = true;
    chart.hidden = true;
    hud.append(rendering, network, transfer, sessionTransfer, chart);

    const translate = (key, values = {}) => {
      const localize = window.NocnyKursLocale?.t || window.MikroSprintLocale?.t;
      return localize ? localize(key, values) : key.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
    };
    const formatBytes = bytes => {
      const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
      let value = bytes, unit = 0;
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
      }
      return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
    };
    container.appendChild(hud);

    const chartContext = typeof chart.getContext === 'function' ? chart.getContext('2d') : null;
    function drawNetworkChart(now, rates) {
      if (!sampleOnline) return;
      if (lastRateHistorySample === null || now - lastRateHistorySample >= 1000) {
        rateHistory.push({ at: now, rx: rates.rx ?? 0, tx: rates.tx ?? 0 });
        lastRateHistorySample = now;
      }
      while (rateHistory.length && rateHistory[0].at < now - CHART_WINDOW_MS) rateHistory.shift();
      if (!chartContext) return;
      const width = chart.width, height = chart.height;
      chartContext.clearRect(0, 0, width, height);
      chartContext.fillStyle = '#ffffff12';
      chartContext.fillRect(0, 0, width, height);
      if (rateHistory.length < 2) return;
      const max = Math.max(1, ...rateHistory.flatMap(point => [point.rx, point.tx]));
      const x = point => ((point.at - (now - CHART_WINDOW_MS)) / CHART_WINDOW_MS) * width;
      const line = (key, color) => {
        chartContext.beginPath();
        chartContext.strokeStyle = color;
        chartContext.lineWidth = 1.5;
        rateHistory.forEach((point, index) => {
          const y = height - 2 - (point[key] / max) * (height - 5);
          if (index === 0) chartContext.moveTo(x(point), y);
          else chartContext.lineTo(x(point), y);
        });
        chartContext.stroke();
      };
      line('rx', '#67d8ff');
      line('tx', '#ffd166');
    }
    let sampleOnline = false;

    const formatMs = value => value === null ? '—' : String(Math.round(value));
    function updateNetwork() {
      const sample = window.GamePerformanceNetwork.snapshot();
      sampleOnline = sample.online;
      const compactVersion = /^(sha-)?[a-f0-9]{40}$/i.test(sample.version)
        ? sample.version.slice(0, sample.version.startsWith('sha-') ? 12 : 8) : sample.version;
      const server = sample.online ? compactVersion || '—' : 'LOCAL';
      const clients = sample.online ? ` · CLIENTS ${sample.clientCount ?? '—'}` : '';
      network.textContent = `PING ${formatMs(sample.ping)} ms · JITTER ${formatMs(sample.jitter)} ms · SERVER ${server}${clients}`;
      network.title = sample.online ? sample.version : '';
      const rates = window.GamePerformanceNetwork.rates();
      const format = value => value === null ? '—' : (value / 1000).toFixed(1);
      transfer.hidden = !sample.online;
      transfer.textContent = `RX ${format(rates.rx)} KB/s · TX ${format(rates.tx)} KB/s · AVG 5S · ${rates.rx === null || rates.tx === null ? '—' : ((rates.rx + rates.tx) * 3600 / 1000000).toFixed(1)} MB/h`;
      transfer.title = '5-second rolling average of application payload bytes; excludes WebSocket/TLS overhead and transport compression';
      chart.hidden = !sample.online;
      if (!sample.online) rateHistory = [];
      drawNetworkChart(performance.now(), rates);
      sessionTransfer.hidden = !sample.online || !sample.socketTransferAvailable;
      sessionTransfer.textContent = translate('TCP ↑ {up} · ↓ {down}', {
        up: formatBytes(sample.uploadBytes), down: formatBytes(sample.downloadBytes)
      });
      sessionTransfer.title = translate('Transfer TCP w tej sesji: wysłano {up}, odebrano {down}', {
        up: formatBytes(sample.uploadBytes), down: formatBytes(sample.downloadBytes)
      });
      sessionTransfer.setAttribute('aria-label', sessionTransfer.title);
    }
    updateNetwork();

    let previousFrame = null;
    let frames = 0;
    let frameTotal = 0;
    let renderTotal = 0;
    let lastNetworkUpdate = null;

    function resetFrames() {
      previousFrame = null;
      frames = frameTotal = renderTotal = 0;
    }
    document.addEventListener('visibilitychange', () => {
      resetFrames();
      rendering.textContent = 'FPS — · FRAME — ms · RENDER — ms';
      updateNetwork();
    });

    return (timestamp, renderTime) => {
      if (document.hidden) return;
      if (lastNetworkUpdate === null || timestamp - lastNetworkUpdate >= 600) {
        updateNetwork();
        lastNetworkUpdate = timestamp;
      }
      if (previousFrame !== null) {
        const frameTime = timestamp - previousFrame;
        if (frameTime <= 0 || frameTime >= 1000) resetFrames();
        else {
          frames++;
          frameTotal += frameTime;
          renderTotal += renderTime;
        }
      }
      previousFrame = timestamp;
      if (frameTotal < 600 || frames < 2) return;

      const fps = Math.round(frames * 1000 / frameTotal);
      const averageFrame = frameTotal / frames;
      const averageRender = renderTotal / frames;
      rendering.textContent = `FPS ${fps} · FRAME ${averageFrame.toFixed(1)} ms · RENDER ${averageRender.toFixed(1)} ms`;
      frames = frameTotal = renderTotal = 0;
    };
  };
})();
