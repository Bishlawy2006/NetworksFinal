// public/metrics.js: live server metrics. Polls /metrics once a second and updates the
// numbers in place, so they change live without reloading the page.
'use strict';

const POLL_MS = 1000;

function setText(id, value) {
  document.getElementById(id).textContent = value;
}

function formatUptime(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h ? `${h}h ${m}m` : `${m}m ${s}s`;
}

function render(data) {
  const c = data.connections;
  setText('open', c.open);
  setText('joined', c.joined);
  setText('protocols', `${c.byProtocol.A || 0} / ${c.byProtocol.B || 0}`);
  setText('rtt', c.avgRttMs === null ? '–' : c.avgRttMs);
  // textContent, never innerHTML: usernames are typed by users
  document.getElementById('online').replaceChildren(...c.online.map((name) => {
    const item = document.createElement('li');
    item.textContent = name;
    return item;
  }));
  setText('msg-rate', data.messages.perSecond);
  setText('msg-minute', data.messages.lastMinute);
  setText('msg-total', data.messages.total);
  setText('bytes-in', Math.round(data.bytes.inPerSecond));
  setText('bytes-out', Math.round(data.bytes.outPerSecond));
  setText('uptime', formatUptime(data.uptimeSeconds));
}

async function poll() {
  const status = document.getElementById('updated');
  try {
    const response = await fetch('/metrics', { cache: 'no-store' });
    render(await response.json());
    status.dataset.state = 'ok';
    status.textContent = `Live · updated ${new Date().toLocaleTimeString()}`;
  } catch {
    // Keep the last numbers on screen but say clearly that they are stale.
    status.dataset.state = 'error';
    status.textContent = 'Server unreachable · retrying…';
  } finally {
    setTimeout(poll, POLL_MS); // after the reply, so a slow server never gets overlapping requests
  }
}

poll();
