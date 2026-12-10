'use strict';

const $ = (selector) => document.querySelector(selector);
const signedOut = $('#signed-out');
const dashboard = $('#dashboard');
const globalError = $('#global-error');
let guilds = [];
let channels = [];
let jssipUa = null;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function showMessage(element, message, isError = false) {
  element.textContent = message || '';
  element.classList.toggle('message-error', Boolean(isError));
  element.classList.toggle('message-success', Boolean(message) && !isError);
}

function statusValue(element, ready, good, bad) {
  element.textContent = ready ? good : bad;
  element.classList.toggle('online', Boolean(ready));
  element.classList.toggle('offline', !ready);
}

function setOptions(select, items, placeholder, labelKey = 'name') {
  select.replaceChildren(new Option(placeholder, ''));
  for (const item of items) select.add(new Option(item[labelKey], item.id));
}

async function loadIdentity() {
  const result = await api('/api/me');
  if (!result.user) {
    signedOut.classList.remove('hidden');
    dashboard.classList.add('hidden');
    $('#login').classList.remove('hidden');
    $('#logout').classList.add('hidden');
    $('#identity').classList.add('hidden');
    return false;
  }

  signedOut.classList.add('hidden');
  dashboard.classList.remove('hidden');
  $('#login').classList.add('hidden');
  $('#logout').classList.remove('hidden');
  $('#identity').textContent = result.user.username;
  $('#identity').classList.remove('hidden');
  return true;
}

async function loadStatus() {
  const [status, provider] = await Promise.all([api('/api/status'), api('/api/sip/provider')]);
  statusValue($('#discord-status'), status.discord.ready, 'Connected', 'Offline');
  $('#discord-detail').textContent = `${status.discord.guilds} server(s)`;
  statusValue($('#sip-status'), status.sip.connected, 'Connected', 'Waiting');
  $('#sip-detail').textContent = `${status.sip.host}:${status.sip.port} · PBX registration ${status.sip.registered ? 'active' : 'waiting'}`;
  $('#call-status').textContent = String(status.calls.active);
  $('#call-detail').textContent = `${status.calls.maximum} maximum concurrent calls`;
  $('#provider-host').textContent = provider.host;
  $('#provider-port').textContent = String(provider.port);
  $('#provider-username').textContent = provider.username;
}

async function loadGuilds() {
  const result = await api('/api/guilds');
  guilds = result.guilds;
  setOptions($('#guild'), guilds, 'Select a server');
}

async function loadChannels(guildId) {
  if (!guildId) {
    channels = [];
    setOptions($('#target'), [], 'Select a voice channel');
    return;
  }
  const result = await api(`/api/guilds/${encodeURIComponent(guildId)}/channels`);
  channels = result.channels;
  setOptions($('#target'), channels.map((channel) => ({ id: channel.id, name: `${channel.name} (${channel.members})` })), 'Select a voice channel');
}

async function loadRoutes() {
  const result = await api('/api/routes');
  const body = $('#routes');
  body.replaceChildren();
  if (!result.routes.length) {
    body.innerHTML = '<tr><td colspan="4" class="empty">No routes configured.</td></tr>';
    return;
  }

  for (const route of result.routes) {
    const guild = guilds.find((item) => item.id === route.guildId);
    const target = route.type === 'channel'
      ? channels.find((item) => item.id === route.targetId)?.name || route.targetId
      : `User ${route.targetId}`;
    const row = document.createElement('tr');
    row.innerHTML = `<td><code>${escapeHtml(route.extension)}</code></td>
      <td><span class="route-type">${escapeHtml(route.type)}</span><small>${escapeHtml(guild?.name || route.guildId)}</small></td>
      <td>${escapeHtml(route.label || target)}</td>
      <td><button class="table-action" data-delete="${escapeHtml(route.extension)}" type="button">Remove</button></td>`;
    body.append(row);
  }
}

async function loadSettings() {
  const settings = await api('/api/settings');
  $('#fuzzy-enabled').checked = settings.fuzzyDialEnabled;
  $('#fuzzy-prefix').value = settings.fuzzyDialPrefix;
  $('#fuzzy-min').value = settings.fuzzyDialMinDigits;
}

async function loadCalls() {
  const result = await api('/api/calls?limit=30');
  const body = $('#calls');
  body.replaceChildren();
  if (!result.calls.length) {
    body.innerHTML = '<tr><td colspan="6" class="empty">No calls yet.</td></tr>';
    return;
  }
  for (const call of result.calls) {
    const row = document.createElement('tr');
    const started = call.started_at ? new Date(`${call.started_at.replace(' ', 'T')}Z`).toLocaleString() : '—';
    row.innerHTML = `<td>${escapeHtml(started)}</td>
      <td>${escapeHtml(call.caller || 'Unknown')}</td>
      <td><code>${escapeHtml(call.destination)}</code></td>
      <td>${escapeHtml(call.route_label || call.route_extension)}</td>
      <td><span class="call-status ${escapeHtml(call.status)}">${escapeHtml(call.status)}</span></td>
      <td>${call.duration_seconds == null ? '—' : `${Number(call.duration_seconds)}s`}</td>`;
    body.append(row);
  }
}

async function refreshAll() {
  globalError.classList.add('hidden');
  try {
    await Promise.all([loadStatus(), loadGuilds(), loadSettings(), loadCalls()]);
    await loadRoutes();
  } catch (error) {
    globalError.textContent = error.message;
    globalError.classList.remove('hidden');
  }
}

function updateDestinationInput() {
  const isUser = $('#type').value === 'user';
  $('#target').classList.toggle('hidden', isUser);
  $('#target-user').classList.toggle('hidden', !isUser);
  $('#target').required = !isUser;
  $('#target-user').required = isUser;
  $('#destination-field label').textContent = isUser ? 'Discord user ID' : 'Voice channel';
}

$('#type').addEventListener('change', updateDestinationInput);
$('#guild').addEventListener('change', () => loadChannels($('#guild').value).catch((error) => showMessage($('#route-message'), error.message, true)));
$('#route-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const type = $('#type').value;
  const targetId = type === 'user' ? $('#target-user').value.trim() : $('#target').value;
  try {
    await api('/api/routes', {
      method: 'POST',
      body: JSON.stringify({
        extension: $('#extension').value.trim(),
        type,
        guildId: $('#guild').value,
        targetId,
        label: $('#label').value.trim(),
      }),
    });
    showMessage($('#route-message'), 'Extension saved.');
    $('#extension').value = '';
    $('#label').value = '';
    await loadRoutes();
  } catch (error) {
    showMessage($('#route-message'), error.message, true);
  }
});

$('#routes').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-delete]');
  if (!button) return;
  try {
    await api(`/api/routes/${encodeURIComponent(button.dataset.delete)}`, { method: 'DELETE' });
    await loadRoutes();
  } catch (error) {
    showMessage($('#route-message'), error.message, true);
  }
});

$('#settings-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        fuzzyDialEnabled: $('#fuzzy-enabled').checked,
        fuzzyDialPrefix: $('#fuzzy-prefix').value.trim(),
        fuzzyDialMinDigits: Number($('#fuzzy-min').value),
      }),
    });
    showMessage($('#settings-message'), 'Dial plan saved.');
  } catch (error) {
    showMessage($('#settings-message'), error.message, true);
  }
});

$('#jssip-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!window.JsSIP) {
    showMessage($('#jssip-message'), 'JsSIP failed to load from the local vendor bundle.', true);
    return;
  }
  if (jssipUa) jssipUa.stop();
  try {
    const socket = new window.JsSIP.WebSocketInterface($('#jssip-ws').value.trim());
    jssipUa = new window.JsSIP.UA({
      sockets: [socket],
      uri: $('#jssip-uri').value.trim(),
      password: $('#jssip-password').value,
      register: true,
      register_expires: 300,
      session_timers: false,
      user_agent: 'Sippycup-JsSIP-Probe',
    });
    jssipUa.on('connecting', () => { $('#jssip-status').textContent = 'Connecting'; });
    jssipUa.on('connected', () => { $('#jssip-status').textContent = 'WebSocket connected'; });
    jssipUa.on('registered', () => { $('#jssip-status').textContent = 'Registered'; showMessage($('#jssip-message'), 'SIP registration succeeded.'); $('#jssip-stop').disabled = false; });
    jssipUa.on('unregistered', () => { $('#jssip-status').textContent = 'Unregistered'; $('#jssip-stop').disabled = true; });
    jssipUa.on('registrationFailed', (event) => { $('#jssip-status').textContent = 'Registration failed'; showMessage($('#jssip-message'), event.cause || 'SIP registration failed', true); });
    jssipUa.on('disconnected', () => { $('#jssip-status').textContent = 'Disconnected'; });
    jssipUa.start();
    $('#jssip-status').textContent = 'Starting';
    showMessage($('#jssip-message'), 'Connecting to the SIP WebSocket endpoint…');
  } catch (error) {
    showMessage($('#jssip-message'), error.message, true);
  }
});

$('#jssip-stop').addEventListener('click', () => {
  if (jssipUa) { jssipUa.unregister({ all: true }); jssipUa.stop(); jssipUa = null; }
  $('#jssip-status').textContent = 'Stopped';
  $('#jssip-stop').disabled = true;
});

window.addEventListener('beforeunload', () => { if (jssipUa) jssipUa.stop(); });

$('#refresh').addEventListener('click', refreshAll);
$('#logout').addEventListener('click', async () => {
  await api('/auth/logout', { method: 'POST' });
  window.location.reload();
});

(async () => {
  try {
    const authenticated = await loadIdentity();
    if (authenticated) {
      updateDestinationInput();
      await refreshAll();
      setInterval(() => loadStatus().catch(() => {}), 15000);
      setInterval(() => loadCalls().catch(() => {}), 30000);
    }
  } catch (error) {
    globalError.textContent = error.message;
    globalError.classList.remove('hidden');
  }
})();
