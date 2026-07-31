const $ = (selector) => document.querySelector(selector);
let settings = { apiBaseUrl: '', skyrimExecutable: '' };
let authenticated = false;
let account = null;

function setMessage(text, success = false) {
  $('#message').textContent = text;
  $('#message').classList.toggle('success', success);
}

function renderAuth() {
  $('#signedOut').hidden = authenticated;
  $('#signedIn').hidden = !authenticated;
  $('#welcome').textContent = `Welcome${account?.username ? `, ${account.username}` : ''}`;
  $('#playButton').disabled = !(authenticated && settings.skyrimExecutable);
  $('#playHint').textContent = !authenticated
    ? 'Sign in and choose Skyrim to play.'
    : settings.skyrimExecutable ? 'Ready to enter Veloria.' : 'Choose your Skyrim executable to continue.';
}

function apiUrl(path) {
  return `${settings.apiBaseUrl.replace(/\/$/, '')}${path}`;
}

async function request(path, options = {}) {
  if (!settings.apiBaseUrl) throw new Error('Set the website/API URL in Launcher settings first.');
  if (!/^https:\/\//i.test(settings.apiBaseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(settings.apiBaseUrl)) {
    throw new Error('Use HTTPS for remote APIs. HTTP is only allowed for local development.');
  }
  const response = await fetch(apiUrl(path), {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message || 'The request could not be completed.');
  return body;
}

async function restoreSession() {
  const token = await window.veloria.getSession();
  if (!token || !settings.apiBaseUrl) return;
  try {
    const body = await request('/auth/me', { headers: { Authorization: `Bearer ${token}` } });
    account = body.account;
    authenticated = true;
    setMessage('Session restored.', true);
  } catch {
    await window.veloria.clearSession();
  }
}

$('#loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  setMessage('Signing in…');
  try {
    const body = await request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identity: $('#identity').value, password: $('#password').value })
    });
    if (!body.accessToken || !body.account) throw new Error('The server returned an invalid login response.');
    await window.veloria.saveSession(body.accessToken, $('#remember').checked);
    account = body.account;
    authenticated = true;
    $('#password').value = '';
    setMessage('Signed in successfully.', true);
    renderAuth();
  } catch (error) { setMessage(error.message); }
});

$('#logoutButton').addEventListener('click', async () => {
  await window.veloria.clearSession();
  authenticated = false;
  account = null;
  setMessage('Signed out.', true);
  renderAuth();
});

$('#registerButton').addEventListener('click', () => {
  if (!settings.apiBaseUrl) return setMessage('Set the website/API URL before registering.');
  window.open(`${settings.apiBaseUrl.replace(/\/$/, '')}/register`, '_blank', 'noopener');
});

$('#browseButton').addEventListener('click', async () => {
  const selected = await window.veloria.pickSkyrim();
  if (!selected) return;
  settings.skyrimExecutable = selected;
  settings = await window.veloria.saveSettings(settings);
  $('#skyrimPath').value = selected;
  renderAuth();
});

$('#playButton').addEventListener('click', async () => {
  try {
    await window.veloria.launchSkyrim();
    setMessage('Skyrim launched.', true);
  } catch (error) { setMessage(error.message); }
});

$('#settingsButton').addEventListener('click', () => {
  $('#apiBaseUrl').value = settings.apiBaseUrl;
  $('#settingsDialog').showModal();
});

$('#settingsForm').addEventListener('submit', async (event) => {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  settings.apiBaseUrl = $('#apiBaseUrl').value.trim();
  settings = await window.veloria.saveSettings(settings);
  $('#settingsDialog').close();
  setMessage('Settings saved.', true);
});

(async function initialize() {
  settings = await window.veloria.getSettings();
  $('#skyrimPath').value = settings.skyrimExecutable;
  await restoreSession();
  renderAuth();
})();
