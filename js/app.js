/**
 * app.js - Web Bluetooth Companion Main Controller
 */

import { BleClient, isSamePreset } from './ble.js';
import { notify, askConfirm } from './messages.js';
import { calculateBatteryPercentage, getBatteryStatusColor } from './lipo.js';
import { play3600HzPattern } from './audio.js';
import { DiveChart } from './chart.js';

const ble = new BleClient();
let chart = null;
let currentDives = [];
let activeDive = null;
let lastBatteryMv = 0;
let otaFirmwareBytes = null;
let deferredInstallPrompt = null;

// Presets are shown to the user as profiles 1-3. There are exactly three, one per
// device slot. `dirty` marks edits that aren't saved on the device yet.
// Default Presets Model
let currentPresetIndex = 0;
let presets = [
  {
    name: 'Standard',
    dirty: false,
    alarms: [
      { depth_m: 10.0, direction: 0, pattern: 1, enabled: true },
      { depth_m: 20.0, direction: 0, pattern: 2, enabled: true },
      { depth_m: 30.0, direction: 0, pattern: 3, enabled: true },
      { depth_m: 15.0, direction: 1, pattern: 1, enabled: true },
      { depth_m: 5.0,  direction: 1, pattern: 4, enabled: true }
    ]
  },
  {
    name: 'Depth',
    dirty: false,
    alarms: [
      { depth_m: 15.0, direction: 0, pattern: 1, enabled: true },
      { depth_m: 25.0, direction: 0, pattern: 2, enabled: true },
      { depth_m: 35.0, direction: 0, pattern: 4, enabled: true },
      { depth_m: 10.0, direction: 1, pattern: 2, enabled: true }
    ]
  },
  {
    name: 'Training',
    dirty: false,
    alarms: [
      { depth_m: 5.0,  direction: 0, pattern: 1, enabled: true },
      { depth_m: 10.0, direction: 0, pattern: 2, enabled: true },
      { depth_m: 3.0,  direction: 1, pattern: 1, enabled: true }
    ]
  }
];

let devicePresets = null;     // Presets as stored on the connected device, if it reports them
let deviceActiveIndex = null; // Active preset reported by the connected device

// `dirty`: changed in the app and not uploaded to the device yet
let deviceSettings = {
  dirty: false,
  activePresetIndex: 0,
  waterDensity: 1025.0,
  diveSampleIntervalMs: 300,
  surfaceExitTimeoutMs: 45000
};

window.addEventListener('DOMContentLoaded', () => {
  // Init Canvas Chart with Hover/Touch interaction callback
  const canvas = document.getElementById('diveChart');
  chart = new DiveChart(canvas, handleChartHover);

  setupEventListeners();
  setupInstallPrompt();
  loadStoredSettings();
  syncSettingsForm();
  loadDivesFromStorage();
  updateBatteryUI(0, 0);

  // Unregister SW on localhost to prevent stale caching during development
  if ('serviceWorker' in navigator) {
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
      navigator.serviceWorker.getRegistrations().then((registrations) => {
        for (const reg of registrations) {
          reg.unregister();
        }
      });
      if ('caches' in window) {
        caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))));
      }
    } else {
      navigator.serviceWorker.register('./sw.js').catch((err) => console.log('SW registration failed:', err));
    }
  }
});

function setupEventListeners() {
  // Connect Button
  const btnConnect = document.getElementById('btnConnect');
  btnConnect.addEventListener('click', async () => {
    if (ble.isConnected) {
      ble.disconnect();
      return;
    }

    try {
      btnConnect.disabled = true;
      btnConnect.innerText = 'Connecting...';
      await ble.connect(handleStatusUpdate, handleDisconnect);
      setConnectedState(true);

      // Read initial config from device
      try {
        const config = await ble.readConfig();
        deviceActiveIndex = config.settings.activePresetIndex;
        document.getElementById('statusFirmware').innerText = config.fwVersion ?? 'Older than 1.3.0';
        const prepared = deviceSettings.dirty ? deviceSettings : null;
        // The active profile always comes from the device
        deviceSettings = { ...(prepared ?? config.settings), activePresetIndex: deviceActiveIndex, dirty: !!prepared };
        if (config.presets) adoptDevicePresets(config.presets);
        // Open on unsaved work, if there is any, so it doesn't look lost
        const unsaved = presets[currentPresetIndex].dirty ? currentPresetIndex : presets.findIndex((p) => p.dirty);
        selectPreset(unsaved === -1 ? deviceActiveIndex : unsaved);
        syncSettingsForm();
        saveSettingsToStorage();
        if (prepared) await uploadSettings('The settings you prepared are now on the device.');
      } catch (e) {
        console.warn('Could not read settings from device:', e);
      }
    } catch (err) {
      console.error('Connection failed:', err);
      notify.error('Bluetooth connection failed: ' + err.message);
      setConnectedState(false);
    } finally {
      btnConnect.disabled = false;
    }
  });

  // Tab Navigation
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));

      btn.classList.add('active');
      const target = document.getElementById(btn.dataset.tab);
      if (target) target.classList.add('active');

      if (btn.dataset.tab === 'tab-logs') {
        chart.resize();
      }
    });
  });

  // Profile Selector Pills
  document.querySelectorAll('.preset-pill').forEach((pill, idx) => {
    pill.addEventListener('click', () => selectPreset(idx));
  });

  // Preset Name Input
  const presetNameInput = document.getElementById('presetNameInput');
  presetNameInput.addEventListener('change', (e) => {
    presets[currentPresetIndex].name = e.target.value.trim() || `Profile ${currentPresetIndex + 1}`;
    markPresetEdited();
  });

  // Add Alarm Row
  document.getElementById('btnAddAlarm').addEventListener('click', () => {
    if (presets[currentPresetIndex].alarms.length >= 8) {
      notify.warn('Maximum of 8 alarms per profile allowed.');
      return;
    }
    presets[currentPresetIndex].alarms.push({
      depth_m: 10.0,
      direction: 0,
      pattern: 1,
      enabled: true
    });
    renderAlarmTable();
    markPresetEdited();
  });

  // Save Profile to Device
  document.getElementById('btnSavePreset').addEventListener('click', async () => {
    const index = currentPresetIndex;
    try {
      await savePresetToDevice(index);
      notify.ok(`Profile ${index + 1} "${presets[index].name}" saved to device!`);
    } catch (e) {
      notify.error('Failed to save profile: ' + e.message);
    }
  });

  // Discard Unsaved Changes
  document.getElementById('btnDiscardPreset').addEventListener('click', () => {
    presets[currentPresetIndex] = { ...structuredClone(devicePresets[currentPresetIndex]), dirty: false };
    selectPreset(currentPresetIndex);
    saveSettingsToStorage();
  });

  // Set Profile as Active on Device
  document.getElementById('btnActivatePreset').addEventListener('click', async () => {
    const index = currentPresetIndex;
    const btn = document.getElementById('btnActivatePreset');
    btn.disabled = true;
    try {
      // Save first, so the device never activates an older version of the profile
      await savePresetToDevice(index);
      await ble.writeSettings({ ...deviceSettings, activePresetIndex: index });
      await waitForActivePreset(index);
      deviceSettings.activePresetIndex = index;
      saveSettingsToStorage();
      notify.ok(`The device confirmed profile ${index + 1} "${presets[index].name}" as active.`);
    } catch (e) {
      notify.error('Failed to activate profile: ' + e.message);
    } finally {
      updatePresetPills();
    }
  });

  // Sync Dives Button
  document.getElementById('btnSyncLogs').addEventListener('click', syncDives);

  // Clear Dives Button
  document.getElementById('btnClearLogs').addEventListener('click', async () => {
    if (!await askConfirm('Delete all dive logs from the device? This cannot be undone.', 'Delete logs', true)) return;
    if (!ble.isConnected) {
      notify.warn('Connect to device first.');
      return;
    }
    try {
      await ble.deleteAllDives();
      currentDives = [];
      localStorage.removeItem('dive_alarm_logs');
      renderLogList();
      chart.setData(null);
      notify.ok('All dive logs deleted from device.');
    } catch (e) {
      notify.error('Failed to clear logs: ' + e.message);
    }
  });

  // Export CSV
  document.getElementById('btnExportCsv').addEventListener('click', exportActiveDiveCsv);

  // Export JSON
  document.getElementById('btnExportJson').addEventListener('click', exportActiveDiveJson);

  // Demo / Simulator Mode Button (for testing without hardware)
  document.getElementById('btnDemoMode').addEventListener('click', loadDemoData);

  // Save Device Settings
  document.getElementById('btnSaveSettings').addEventListener('click', async () => {
    deviceSettings.waterDensity = parseFloat(document.getElementById('settingWaterDensity').value) || 1025.0;
    deviceSettings.diveSampleIntervalMs = parseInt(document.getElementById('settingSampleInterval').value, 10) || 300;
    deviceSettings.surfaceExitTimeoutMs = parseInt(document.getElementById('settingSurfaceTimeout').value, 10) || 45000;
    deviceSettings.dirty = true;
    saveSettingsToStorage();

    if (!ble.isConnected) {
      notify.ok('Settings saved in the app. They will be uploaded when you connect.');
      return;
    }
    await uploadSettings('Device settings updated!');
  });

  // OTA File Selection
  const otaFileInput = document.getElementById('otaFileInput');
  const otaFileName = document.getElementById('otaFileName');
  const btnStartOta = document.getElementById('btnStartOta');
  const otaStatusText = document.getElementById('otaStatusText');

  otaFileInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    otaFirmwareBytes = null;
    btnStartOta.disabled = true;

    if (!file) {
      otaFileName.innerText = 'No file selected';
      otaStatusText.innerText = '';
      return;
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const maxPartitionSize = 0x160000; // 1,441,792 bytes (app0 / app1)
    if (bytes.length === 0 || bytes[0] !== 0xE9) {
      otaFileName.innerText = `Invalid firmware image: ${file.name}`;
      otaStatusText.innerText = 'Expected an ESP32 application .bin (magic byte 0xE9).';
      return;
    }
    if (bytes.length > maxPartitionSize) {
      otaFileName.innerText = `File too large: ${file.name} (${(bytes.length / 1024).toFixed(1)} KB)`;
      otaStatusText.innerText = `Exceeds OTA partition size (${maxPartitionSize / 1024} KB).`;
      return;
    }

    otaFirmwareBytes = bytes;
    otaFileName.innerText = `${file.name} (${(bytes.length / 1024).toFixed(1)} KB)`;
    otaStatusText.innerText = 'Ready to flash.';
    btnStartOta.disabled = false;
  });

  // OTA Flash Button
  btnStartOta.addEventListener('click', async () => {
    if (!otaFirmwareBytes) return;
    if (!ble.isConnected) {
      notify.warn('Connect to the device first to flash firmware.');
      return;
    }
    // Below 2.5 V no battery is connected (as in the firmware). A power cut is not dangerous,
    // because the running firmware stays until the new one has fully arrived.
    const lowBattery = lastBatteryMv >= 2500 && lastBatteryMv < 3700;
    const question = lowBattery
      ? `The battery reads ${(lastBatteryMv / 1000).toFixed(2)} V, which is low. If the power runs out, the update stops and the current firmware stays. Continue only if the device is on USB power or has no battery.`
      : 'Start the wireless firmware update? Keep the device close until it restarts.';
    if (!await askConfirm(question, lowBattery ? 'Update anyway' : 'Start update')) {
      return;
    }

    const otaBar = document.getElementById('otaProgressBar');
    const otaInner = document.getElementById('otaProgressInner');
    otaBar.style.display = 'block';
    otaInner.style.width = '0%';
    btnStartOta.disabled = true;
    otaFileInput.disabled = true;
    otaStatusText.innerText = 'Starting OTA update...';

    try {
      await ble.uploadFirmwareOta(otaFirmwareBytes, (pct, sent, total) => {
        otaInner.style.width = `${pct}%`;
        otaStatusText.innerText = `Uploading: ${pct}% (${(sent / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} KB)`;
      });
      otaInner.style.width = '100%';
      otaStatusText.innerText = 'Update complete! Device is rebooting into the new firmware.';
      notify.ok('Firmware update succeeded! The device is rebooting.');
    } catch (err) {
      console.error('OTA failed:', err);
      otaStatusText.innerText = `OTA failed: ${err.message}`;
      notify.error('OTA update failed: ' + err.message);
    } finally {
      btnStartOta.disabled = !otaFirmwareBytes;
      otaFileInput.disabled = false;
    }
  });
}

function setupInstallPrompt() {
  const btnInstall = document.getElementById('btnInstallApp');
  if (!btnInstall) return;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    btnInstall.style.display = 'inline-flex';
  });

  btnInstall.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    btnInstall.style.display = 'none';
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    btnInstall.style.display = 'none';
  });
}

function syncSettingsForm() {
  const densityEl = document.getElementById('settingWaterDensity');
  const intervalEl = document.getElementById('settingSampleInterval');
  const timeoutEl = document.getElementById('settingSurfaceTimeout');

  if (densityEl) {
    densityEl.value = Math.abs(deviceSettings.waterDensity - 1000.0) < 1.0 ? '1000.0' : '1025.0';
  }
  if (intervalEl) {
    intervalEl.value = String(deviceSettings.diveSampleIntervalMs || 300);
  }
  if (timeoutEl) {
    timeoutEl.value = String(deviceSettings.surfaceExitTimeoutMs || 45000);
  }
}

function setConnectedState(connected) {
  const badge = document.getElementById('connBadge');
  const btn = document.getElementById('btnConnect');

  if (connected) {
    badge.className = 'badge badge-connected';
    badge.innerText = 'Connected';
    btn.innerText = 'Disconnect';
    btn.className = 'btn btn-danger btn-sm';
  } else {
    badge.className = 'badge badge-disconnected';
    badge.innerText = 'Disconnected';
    btn.innerText = 'Connect Device';
    btn.className = 'btn btn-primary btn-sm';
  }
}

function handleDisconnect() {
  setConnectedState(false);
  updateBatteryUI(0, 0);
  document.getElementById('statusState').innerText = '--';
  document.getElementById('statusBaseline').innerText = '--';
  document.getElementById('statusFirmware').innerText = '--';
  deviceActiveIndex = null;
  devicePresets = null;
  updatePresetPills();
}

function handleStatusUpdate(s) {
  document.getElementById('statusState').innerText = s.stateName;
  document.getElementById('statusBaseline').innerText = `${s.surfacePressure.toFixed(1)} mbar`;
  updateBatteryUI(s.vbatMv, s.vbatRaw);
  if (s.activePreset !== deviceActiveIndex) {
    deviceActiveIndex = s.activePreset;
    updatePresetPills();
  }
}

function updateBatteryUI(mv, raw) {
  lastBatteryMv = mv || 0;
  const pct = calculateBatteryPercentage(mv);
  const color = getBatteryStatusColor(pct);

  const elPct = document.getElementById('statusBatPct');
  const elVolt = document.getElementById('statusBatVolt');

  if (mv > 0) {
    elPct.innerText = `${pct}%`;
    elPct.style.color = color;
    elVolt.innerText = `${(mv / 1000).toFixed(2)} V (${raw} ADC)`;
  } else {
    elPct.innerText = '--';
    elPct.style.color = 'var(--text-muted)';
    elVolt.innerText = 'Not connected';
  }
}

function selectPreset(index) {
  currentPresetIndex = index;
  updatePresetPills();
  renderAlarmTable();
}

function updatePresetPills() {
  document.querySelectorAll('.preset-pill').forEach((pill, idx) => {
    pill.classList.toggle('active', idx === currentPresetIndex);
    pill.querySelector('.preset-pill-name').innerText = `${idx + 1}. ${presets[idx].name}`;

    const notes = [];
    if (idx === deviceActiveIndex) notes.push('● Active');
    if (presets[idx].dirty) notes.push('Not saved');
    pill.querySelector('.preset-pill-note').innerText = notes.join(' · ') || '\u00a0';
    pill.classList.toggle('dirty', presets[idx].dirty);
  });

  const current = presets[currentPresetIndex];
  document.getElementById('presetNameInput').value = current.name;
  document.getElementById('btnDiscardPreset').disabled = !(current.dirty && devicePresets);
  document.getElementById('btnActivatePreset').disabled = false;
}

function markPresetEdited() {
  presets[currentPresetIndex].dirty = true;
  updatePresetPills();
  saveSettingsToStorage();
}

// Takes over what the device has stored, except where there are unsaved edits.
function adoptDevicePresets(stored) {
  devicePresets = stored;
  presets = presets.map((preset, idx) => {
    if (preset.dirty && !isSamePreset(preset, stored[idx])) return preset;
    // Devices set up before the rename still hold the old name: the new one needs saving.
    if (stored[idx].name === 'Deep Hunt') return { ...structuredClone(stored[idx]), name: 'Depth', dirty: true };
    return { ...structuredClone(stored[idx]), dirty: false };
  });
}

// Settings stay `dirty` until the device has them, so a failed upload is retried at the next connection.
async function uploadSettings(successMessage) {
  try {
    await ble.writeSettings(deviceSettings);
    deviceSettings.dirty = false;
    saveSettingsToStorage();
    notify.ok(successMessage);
  } catch (e) {
    notify.error('Failed to update settings: ' + e.message);
  }
}

async function savePresetToDevice(index) {
  if (!ble.isConnected) throw new Error('Connect to the device first.');
  const saved = structuredClone(presets[index]);
  await ble.writePreset(index, saved);

  // Read it back, where the firmware supports that, to be sure it was stored
  const stored = (await ble.readConfig()).presets;
  if (stored) {
    devicePresets = stored;
    if (!isSamePreset(saved, stored[index])) throw new Error('The device did not store the profile.');
  }
  // An edit made while saving is still unsaved
  presets[index].dirty = !isSamePreset(saved, presets[index]);
  updatePresetPills();
  saveSettingsToStorage();
}

// The device reports the preset it is running about once a second.
async function waitForActivePreset(index, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (deviceActiveIndex !== index) {
    if (Date.now() > deadline) throw new Error('The device did not confirm the active profile.');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function renderAlarmTable() {
  const tbody = document.getElementById('alarmTableBody');
  tbody.innerHTML = '';
  const currentAlarms = presets[currentPresetIndex].alarms;

  currentAlarms.forEach((alarm, i) => {
    const tr = document.createElement('tr');

    tr.innerHTML = `
      <td class="alarm-depth">
        <input type="number" step="0.5" min="1" max="100" value="${alarm.depth_m}" data-idx="${i}" class="input-depth" aria-label="Depth in meters"> m
      </td>
      <td>
        <select data-idx="${i}" class="select-dir" aria-label="Direction">
          <option value="0" ${alarm.direction === 0 ? 'selected' : ''}>Descent (↓)</option>
          <option value="1" ${alarm.direction === 1 ? 'selected' : ''}>Ascent (↑)</option>
          <option value="2" ${alarm.direction === 2 ? 'selected' : ''}>Both (↕)</option>
        </select>
      </td>
      <td>
        <select data-idx="${i}" class="select-pattern" aria-label="Sound">
          <option value="1" ${alarm.pattern === 1 ? 'selected' : ''}>1 Short Beep</option>
          <option value="2" ${alarm.pattern === 2 ? 'selected' : ''}>2 Short Beeps</option>
          <option value="3" ${alarm.pattern === 3 ? 'selected' : ''}>3 Short Beeps</option>
          <option value="4" ${alarm.pattern === 4 ? 'selected' : ''}>Long Warning</option>
          <option value="5" ${alarm.pattern === 5 ? 'selected' : ''}>Rapid Pulse</option>
        </select>
      </td>
      <td class="alarm-actions">
        <button class="btn btn-secondary btn-sm btn-preview-sound" data-idx="${i}" data-pattern="${alarm.pattern}" title="Test 3.6 kHz pure tone">🔊</button>
        <button class="alarm-del-btn" data-idx="${i}" title="Remove alarm" aria-label="Remove alarm">✕</button>
      </td>
    `;

    tbody.appendChild(tr);
  });

  // Attach table events
  tbody.querySelectorAll('.input-depth').forEach((el) => {
    el.addEventListener('change', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      presets[currentPresetIndex].alarms[idx].depth_m = parseFloat(e.target.value) || 0;
      markPresetEdited();
    });
  });

  tbody.querySelectorAll('.select-dir').forEach((el) => {
    el.addEventListener('change', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      presets[currentPresetIndex].alarms[idx].direction = parseInt(e.target.value, 10);
      markPresetEdited();
    });
  });

  tbody.querySelectorAll('.select-pattern').forEach((el) => {
    el.addEventListener('change', (e) => {
      const idx = parseInt(e.target.dataset.idx, 10);
      const pattern = parseInt(e.target.value, 10);
      presets[currentPresetIndex].alarms[idx].pattern = pattern;
      const previewBtn = tbody.querySelector(`.btn-preview-sound[data-idx="${idx}"]`);
      if (previewBtn) previewBtn.dataset.pattern = String(pattern);
      markPresetEdited();
    });
  });

  tbody.querySelectorAll('.btn-preview-sound').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.idx, 10);
      const pat = presets[currentPresetIndex].alarms[idx]?.pattern ?? btn.dataset.pattern;
      play3600HzPattern(pat);
    });
  });

  tbody.querySelectorAll('.alarm-del-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.idx, 10);
      presets[currentPresetIndex].alarms.splice(idx, 1);
      renderAlarmTable();
      markPresetEdited();
    });
  });
}

async function syncDives() {
  if (!ble.isConnected) {
    notify.warn('Connect to device first.');
    return;
  }

  const pBar = document.getElementById('logProgressBar');
  const pInner = document.getElementById('logProgressInner');
  pBar.style.display = 'block';
  pInner.style.width = '10%';

  try {
    const count = await ble.getDiveCount();
    if (count === 0) {
      notify.warn('No stored dives found on device.');
      pBar.style.display = 'none';
      return;
    }

    currentDives = [];
    for (let i = 0; i < count; i++) {
      const summary = await ble.getDiveSummary(i);
      if (summary) {
        // Download full dive
        pInner.style.width = `${Math.round(((i + 0.5) / count) * 100)}%`;
        const fullDive = await ble.downloadDive(summary.diveId);
        if (fullDive) {
          currentDives.push(fullDive);
        }
      }
      pInner.style.width = `${Math.round(((i + 1) / count) * 100)}%`;
    }

    renderLogList();
    if (currentDives.length > 0) {
      saveDivesToStorage();
      selectDive(0);
    }
    notify.ok(`Successfully synced ${currentDives.length} dives!`);
  } catch (err) {
    console.error('Dive sync error:', err);
    notify.error('Failed to sync dives: ' + err.message);
  } finally {
    pBar.style.display = 'none';
  }
}

function renderLogList() {
  const container = document.getElementById('logListContainer');
  container.innerHTML = '';

  if (currentDives.length === 0) {
    container.innerHTML = '<div style="color: var(--text-muted); text-align: center; padding: 20px;">No dive records loaded. Click "Sync Logs" or "Load Demo".</div>';
    return;
  }

  currentDives.forEach((d, idx) => {
    const dateStr = d.header.startEpoch > 0
      ? new Date(d.header.startEpoch * 1000).toLocaleString()
      : 'Unanchored Time';
    const durSec = Math.round(d.header.durationMs / 1000);

    const item = document.createElement('div');
    item.className = 'log-item' + (activeDive === d ? ' active' : '');
    item.innerHTML = `
      <div>
        <div style="font-weight: 700; color: var(--accent-cyan);">Dive #${d.header.diveId}</div>
        <div style="font-size: 0.8rem; color: var(--text-muted);">${dateStr}</div>
      </div>
      <div style="text-align: right;">
        <div style="font-weight: 700; font-size: 1.05rem;">${d.header.maxDepthM.toFixed(1)} m</div>
        <div style="font-size: 0.8rem; color: var(--text-muted);">${durSec}s (${d.samples.length} pts)</div>
      </div>
    `;

    item.addEventListener('click', () => selectDive(idx));
    container.appendChild(item);
  });
}

function handleChartHover(info) {
  const elTime = document.getElementById('hudTime');
  const elDepth = document.getElementById('hudDepth');
  const elSpeed = document.getElementById('hudSpeed');
  const elTemp = document.getElementById('hudTemp');

  if (info) {
    const sec = (info.msOffset / 1000).toFixed(1);
    const m = Math.floor(info.msOffset / 60000);
    const s = Math.floor((info.msOffset % 60000) / 1000);
    const timeStr = m > 0 ? `${m}m ${s}s (${sec}s)` : `${sec}s`;

    elTime.innerText = timeStr;
    elDepth.innerText = `${info.depthM.toFixed(2)} m`;
    elTemp.innerText = `${info.tempC.toFixed(1)} °C`;

    const v = info.speedMs;
    if (v > 0.05) {
      elSpeed.innerText = `+${v.toFixed(2)} m/s (Descent)`;
      elSpeed.style.color = '#38bdf8'; // Cyan
    } else if (v < -0.05) {
      elSpeed.innerText = `${v.toFixed(2)} m/s (Ascent)`;
      elSpeed.style.color = '#22c55e'; // Green
    } else {
      elSpeed.innerText = `0.00 m/s (Level)`;
      elSpeed.style.color = '#94a3b8'; // Slate
    }
  } else if (activeDive) {
    const durSec = (activeDive.header.durationMs / 1000).toFixed(1);
    elTime.innerText = `Total: ${durSec}s`;
    elDepth.innerText = `Max: ${activeDive.header.maxDepthM.toFixed(2)} m`;
    elSpeed.innerText = `Hover graph for speed`;
    elSpeed.style.color = '#94a3b8';
    elTemp.innerText = `--`;
  } else {
    elTime.innerText = '--';
    elDepth.innerText = '--';
    elSpeed.innerText = '--';
    elSpeed.style.color = '#94a3b8';
    elTemp.innerText = '--';
  }
}

function selectDive(index) {
  activeDive = currentDives[index];
  renderLogList();
  chart.setData(activeDive);

  // Update summary header
  const durSec = Math.round(activeDive.header.durationMs / 1000);
  document.getElementById('chartTitle').innerText =
    `Dive #${activeDive.header.diveId} Profile — Max: ${activeDive.header.maxDepthM.toFixed(1)} m | Duration: ${durSec} s`;

  // Compute and populate freediving segment metrics
  const stats = chart.getDiveStats();
  if (stats) {
    document.getElementById('statDescentTime').innerText = `${stats.descentTimeSec.toFixed(1)} s`;
    document.getElementById('statHangTime').innerText = `${stats.hangTimeSec.toFixed(1)} s`;
    document.getElementById('statAscentTime').innerText = `${stats.ascentTimeSec.toFixed(1)} s`;
    document.getElementById('statDescentSpeed').innerText = `${stats.avgDescentSpeedMs.toFixed(2)} m/s`;
    document.getElementById('statAscentSpeed').innerText = `${stats.avgAscentSpeedMs.toFixed(2)} m/s`;
  } else {
    document.getElementById('statDescentTime').innerText = '--';
    document.getElementById('statHangTime').innerText = '--';
    document.getElementById('statAscentTime').innerText = '--';
    document.getElementById('statDescentSpeed').innerText = '--';
    document.getElementById('statAscentSpeed').innerText = '--';
  }

  handleChartHover(null);
}

function exportActiveDiveCsv() {
  if (!activeDive) {
    notify.warn('Select a dive first to export.');
    return;
  }
  let csv = 'ms_offset,depth_meters,temperature_celsius\n';
  for (const s of activeDive.samples) {
    csv += `${s.msOffset},${s.depthM.toFixed(2)},${s.tempC.toFixed(2)}\n`;
  }
  downloadBlob(csv, `dive_${activeDive.header.diveId}.csv`, 'text/csv');
}

function exportActiveDiveJson() {
  if (!activeDive) {
    notify.warn('Select a dive first to export.');
    return;
  }
  const jsonStr = JSON.stringify(activeDive, null, 2);
  downloadBlob(jsonStr, `dive_${activeDive.header.diveId}.json`, 'application/json');
}

function downloadBlob(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// Generate realistic simulated freedive data for UI testing & demo
function loadDemoData() {
  const durationMs = 125000; // 2 min 5 sec
  const targetDepth = 32.5;  // 32.5 meters
  const sampleRate = 300;
  const totalSamples = Math.floor(durationMs / sampleRate);

  const samples = [];
  for (let i = 0; i <= totalSamples; i++) {
    const t = i * sampleRate;
    let depth = 0;
    // Descent: 0 to 40s (speed ~0.8 m/s)
    if (t < 40000) {
      depth = (t / 40000) * targetDepth;
    }
    // Bottom phase: 40s to 65s (gliding / exploration)
    else if (t < 65000) {
      depth = targetDepth + Math.sin(t / 2000) * 0.4;
    }
    // Ascent: 65s to 125s (speed ~0.55 m/s)
    else {
      depth = targetDepth - ((t - 65000) / 60000) * targetDepth;
      if (depth < 0) depth = 0;
    }

    // Thermocline simulation: 24.5°C surface -> 18.2°C at 32m
    const temp = 24.5 - (depth / targetDepth) * 6.3 + (Math.random() * 0.05);

    samples.push({
      msOffset: t,
      depthM: parseFloat(depth.toFixed(2)),
      tempC: parseFloat(temp.toFixed(2))
    });
  }

  const demoDive = {
    header: {
      magic: 0x44495645,
      version: 1,
      diveId: 101,
      startEpoch: Math.floor(Date.now() / 1000) - 3600,
      timeValid: true,
      surfacePressureMbar: 1013.25,
      sampleIntervalMs: 300,
      sampleCount: samples.length,
      maxDepthM: targetDepth,
      durationMs: durationMs
    },
    samples: samples
  };

  // Replace existing demo dive #101 without wiping synced real dives
  demoDive.header.isDemo = true;
  const existingIdx = currentDives.findIndex((d) => d.header && d.header.diveId === 101 && d.header.isDemo);
  let targetIdx = 0;
  if (existingIdx >= 0) {
    currentDives[existingIdx] = demoDive;
    targetIdx = existingIdx;
  } else {
    currentDives.unshift(demoDive);
  }
  saveDivesToStorage();
  selectDive(targetIdx);

  // Switch to Logbook tab
  document.querySelector('.tab-btn[data-tab="tab-logs"]').click();
}

// --- Local Storage Persistence ---
function saveDivesToStorage() {
  try {
    localStorage.setItem('dive_alarm_logs', JSON.stringify(currentDives));
  } catch (e) {
    console.warn('Failed to save dive logs to localStorage:', e);
  }
}

function loadDivesFromStorage() {
  try {
    const raw = localStorage.getItem('dive_alarm_logs');
    if (raw) {
      currentDives = JSON.parse(raw);
      renderLogList();
      if (currentDives.length > 0) {
        selectDive(0);
      }
    }
  } catch (e) {
    console.warn('Failed to load dive logs from localStorage:', e);
  }
}

function saveSettingsToStorage() {
  try {
    localStorage.setItem('dive_alarm_presets', JSON.stringify(presets));
    localStorage.setItem('dive_alarm_settings', JSON.stringify(deviceSettings));
  } catch (e) {
    console.warn('Failed to save settings to localStorage:', e);
  }
}

function loadStoredSettings() {
  try {
    const savedPresets = localStorage.getItem('dive_alarm_presets');
    if (savedPresets) {
      presets = migrateStoredPresets(JSON.parse(savedPresets));
    }
    const savedSettings = localStorage.getItem('dive_alarm_settings');
    if (savedSettings) {
      deviceSettings = JSON.parse(savedSettings);
    }
  } catch (e) {
    console.warn('Failed to load settings from localStorage:', e);
  }
  selectPreset(deviceSettings.activePresetIndex || 0);
}

// Earlier versions had no `dirty` flag, and one kept any number of presets with the
// device slot of each in `slot`. Those not on the device are moved to a backup key.
function migrateStoredPresets(stored) {
  if (stored.length === 3 && stored.every((p) => p.dirty !== undefined)) return stored;

  const spare = stored.filter((p) => p.slot === null);
  if (spare.length > 0) {
    localStorage.setItem('dive_alarm_presets_backup', JSON.stringify(spare));
  }
  return presets.map((fallback, idx) => {
    const found = stored.find((p) => p.slot === idx) ?? (stored[idx]?.slot === undefined ? stored[idx] : null);
    if (!found) return fallback;
    const preset = { name: found.name === 'Deep Hunt' ? 'Depth' : found.name, alarms: found.alarms };
    return { ...preset, dirty: !isSamePreset(preset, fallback) };
  });
}
