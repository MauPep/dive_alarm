/**
 * ble.js - Web Bluetooth GATT Interface
 * Matches ICD.md v1.0 specifications
 */

export const UUIDS = {
  SERVICE:    '7a9a0001-c30f-488f-a496-e8d9753df100',
  STATUS:     '7a9a0002-c30f-488f-a496-e8d9753df100',
  TIME_SYNC:  '7a9a0003-c30f-488f-a496-e8d9753df100',
  CONFIG:     '7a9a0004-c30f-488f-a496-e8d9753df100',
  LOG_CTRL:   '7a9a0005-c30f-488f-a496-e8d9753df100',
  LOG_DATA:   '7a9a0006-c30f-488f-a496-e8d9753df100',
  OTA:        '7a9a0007-c30f-488f-a496-e8d9753df100'
};

const PRESET_COUNT = 3;
const MAX_ALARMS = 8;
const ALARM_BYTES = 7;
const SETTINGS_BYTES = 11;
const PRESET_BYTES = 16 + 1 + MAX_ALARMS * ALARM_BYTES;
const VERSION_BYTES = 16;

function encodePreset(preset) {
  const bytes = new Uint8Array(PRESET_BYTES);
  const v = new DataView(bytes.buffer);
  // Name: 16 bytes, NUL-terminated; accented letters take 2 bytes
  new TextEncoder().encodeInto(preset.name, bytes.subarray(0, 15));
  v.setUint8(16, preset.alarms.length);
  preset.alarms.forEach((a, i) => {
    const offset = 17 + i * ALARM_BYTES;
    v.setFloat32(offset, a.depth_m, true);
    v.setUint8(offset + 4, a.direction);
    v.setUint8(offset + 5, a.pattern);
    v.setUint8(offset + 6, a.enabled ? 1 : 0);
  });
  return bytes;
}

function decodePreset(v) {
  const name = new Uint8Array(v.buffer, v.byteOffset, 16);
  const end = name.indexOf(0);
  const alarms = [];
  for (let i = 0; i < Math.min(v.getUint8(16), MAX_ALARMS); i++) {
    const offset = 17 + i * ALARM_BYTES;
    alarms.push({
      depth_m: Math.round(v.getFloat32(offset, true) * 100) / 100,
      direction: v.getUint8(offset + 4),
      pattern: v.getUint8(offset + 5),
      enabled: v.getUint8(offset + 6) !== 0
    });
  }
  return { name: new TextDecoder().decode(name.subarray(0, end === -1 ? 16 : end)), alarms };
}

// Same once stored on the device, whatever its rounding of names and depths
export function isSamePreset(a, b) {
  const other = encodePreset(b);
  return encodePreset(a).every((byte, i) => byte === other[i]);
}

export class BleClient {
  constructor() {
    this.device = null;
    this.server = null;
    this.service = null;
    this.chars = {};
    this.isConnected = false;
    this.onStatus = null;
    this.onDisconnect = null;
    this.logDataResolver = null;
    this.otaResolver = null;
  }

  async connect(onStatusCallback, onDisconnectCallback) {
    this.onStatus = onStatusCallback;
    this.onDisconnect = onDisconnectCallback;

    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ name: 'DiveAlarm-C3' }],
      optionalServices: [UUIDS.SERVICE]
    });

    this.device.addEventListener('gattserverdisconnected', () => {
      this.isConnected = false;
      if (this.onDisconnect) this.onDisconnect();
    });

    this.server = await this.device.gatt.connect();
    this.service = await this.server.getPrimaryService(UUIDS.SERVICE);

    // Discover characteristics
    this.chars.status   = await this.service.getCharacteristic(UUIDS.STATUS);
    this.chars.timeSync = await this.service.getCharacteristic(UUIDS.TIME_SYNC);
    this.chars.config   = await this.service.getCharacteristic(UUIDS.CONFIG);
    this.chars.logCtrl  = await this.service.getCharacteristic(UUIDS.LOG_CTRL);
    this.chars.logData  = await this.service.getCharacteristic(UUIDS.LOG_DATA);
    this.chars.ota      = await this.service.getCharacteristic(UUIDS.OTA);

    // Enable Status notifications
    await this.chars.status.startNotifications();
    this.chars.status.addEventListener('characteristicvaluechanged', (e) => {
      this.handleStatusUpdate(e.target.value);
    });

    // Enable Log Data notifications
    await this.chars.logData.startNotifications();
    this.chars.logData.addEventListener('characteristicvaluechanged', (e) => {
      if (this.logDataResolver) {
        this.logDataResolver(e.target.value);
      }
    });

    // Enable OTA notifications
    await this.chars.ota.startNotifications();
    this.chars.ota.addEventListener('characteristicvaluechanged', (e) => {
      if (this.otaResolver) {
        this.otaResolver(e.target.value);
      }
    });

    this.isConnected = true;

    // Automatic Time Synchronization upon connection
    await this.syncTime();

    return true;
  }

  disconnect() {
    if (this.device && this.device.gatt.connected) {
      this.device.gatt.disconnect();
    }
    this.isConnected = false;
  }

  async syncTime() {
    if (!this.chars.timeSync) return;
    const epochSec = Math.floor(Date.now() / 1000);
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    // Write 64-bit Little-Endian epoch
    view.setBigUint64(0, BigInt(epochSec), true);
    await this.chars.timeSync.writeValueWithoutResponse(buf);
  }

  handleStatusUpdate(dataView) {
    if (dataView.byteLength < 11) return;
    const vbat_raw_adc          = dataView.getUint16(0, true);
    const vbat_mv               = dataView.getUint16(2, true);
    const device_state          = dataView.getUint8(4);
    const active_preset         = dataView.getUint8(5);
    const surface_pressure_mbar = dataView.getFloat32(6, true);
    const time_valid            = dataView.getUint8(10) !== 0;

    const states = ['IDLE_DEEP_SLEEP', 'SURFACE_READY', 'DIVE_ACTIVE', 'SURFACE_POST_DIVE'];

    const status = {
      vbatRaw: vbat_raw_adc,
      vbatMv: vbat_mv,
      stateCode: device_state,
      stateName: states[device_state] || 'UNKNOWN',
      activePreset: active_preset,
      surfacePressure: surface_pressure_mbar,
      timeValid: time_valid
    };

    if (this.onStatus) {
      this.onStatus(status);
    }
  }

  // Older firmware returns the settings only; `presets` and `fwVersion` are then null.
  async readConfig() {
    const val = await this.chars.config.readValue();
    if (val.byteLength < SETTINGS_BYTES) {
      throw new Error(`Unexpected settings length: ${val.byteLength} bytes`);
    }
    const settings = {
      activePresetIndex: val.getUint8(0),
      waterDensity: val.getFloat32(1, true),
      diveSampleIntervalMs: val.getUint16(5, true),
      surfaceExitTimeoutMs: val.getUint32(7, true)
    };
    let presets = null;
    if (val.byteLength >= SETTINGS_BYTES + PRESET_COUNT * PRESET_BYTES) {
      presets = Array.from({ length: PRESET_COUNT }, (_, i) =>
        decodePreset(new DataView(val.buffer, val.byteOffset + SETTINGS_BYTES + i * PRESET_BYTES, PRESET_BYTES)));
    }
    // Firmware 1.3.0 and later adds its version
    const versionAt = SETTINGS_BYTES + PRESET_COUNT * PRESET_BYTES;
    let fwVersion = null;
    if (val.byteLength >= versionAt + VERSION_BYTES) {
      const bytes = new Uint8Array(val.buffer, val.byteOffset + versionAt, VERSION_BYTES);
      fwVersion = new TextDecoder().decode(bytes).split('\0')[0];
    }
    return { settings, presets, fwVersion };
  }

  async writeSettings(settings) {
    const buf = new ArrayBuffer(12);
    const v = new DataView(buf);
    v.setUint8(0, 0x01); // CMD_SETTINGS
    v.setUint8(1, settings.activePresetIndex);
    v.setFloat32(2, settings.waterDensity, true);
    v.setUint16(6, settings.diveSampleIntervalMs, true);
    v.setUint32(8, settings.surfaceExitTimeoutMs, true);
    await this.chars.config.writeValue(buf);
  }

  async writePreset(presetIndex, preset) {
    const pkt = new Uint8Array(2 + PRESET_BYTES);
    pkt[0] = 0x02; // CMD_PRESET
    pkt[1] = presetIndex;
    pkt.set(encodePreset(preset), 2);
    await this.chars.config.writeValue(pkt);
  }

  // Helper for waiting on a notify response
  waitForNotify(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.logDataResolver = null;
        reject(new Error('BLE response timeout'));
      }, timeoutMs);

      this.logDataResolver = (val) => {
        clearTimeout(timer);
        this.logDataResolver = null;
        resolve(val);
      };
    });
  }

  waitForOtaNotify(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.otaResolver = null;
        reject(new Error('OTA response timeout'));
      }, timeoutMs);

      this.otaResolver = (val) => {
        clearTimeout(timer);
        this.otaResolver = null;
        resolve(val);
      };
    });
  }

  async uploadFirmwareOta(firmwareBytes, onProgress) {
    const total = firmwareBytes.byteLength;
    const chunkSize = 200; // Fits safely inside 247-byte ATT MTU
    let started = false;

    try {
      // 1. CMD_OTA_BEGIN (big-endian uint32 size)
      const beginPkt = new Uint8Array(5);
      beginPkt[0] = 0x01;
      beginPkt[1] = (total >>> 24) & 0xFF;
      beginPkt[2] = (total >>> 16) & 0xFF;
      beginPkt[3] = (total >>> 8) & 0xFF;
      beginPkt[4] = total & 0xFF;

      const waitBegin = this.waitForOtaNotify(15000);
      await this.chars.ota.writeValue(beginPkt);
      const beginResp = await waitBegin;
      if (beginResp.getUint8(0) !== 0x01 || beginResp.getUint8(1) !== 0x00) {
        throw new Error(`OTA begin rejected (status ${beginResp.getUint8(1)})`);
      }
      started = true;

      // 2. CMD_OTA_DATA chunks
      let offset = 0;
      while (offset < total) {
        const len = Math.min(chunkSize, total - offset);
        const pkt = new Uint8Array(1 + len);
        pkt[0] = 0x02;
        pkt.set(firmwareBytes.subarray(offset, offset + len), 1);

        const waitData = this.waitForOtaNotify(10000);
        await this.chars.ota.writeValue(pkt);
        const dataResp = await waitData;
        if (dataResp.getUint8(0) !== 0x02 || dataResp.getUint8(1) !== 0x00) {
          throw new Error(`OTA write failed at ${offset} B (status ${dataResp.getUint8(1)})`);
        }

        offset += len;
        const pct = dataResp.byteLength >= 3
          ? dataResp.getUint8(2)
          : Math.round((offset / total) * 100);
        if (onProgress) onProgress(pct, offset, total);
      }

      // 3. CMD_OTA_END
      const waitEnd = this.waitForOtaNotify(15000);
      await this.chars.ota.writeValue(new Uint8Array([0x03]));
      const endResp = await waitEnd;
      if (endResp.getUint8(0) !== 0x03 || endResp.getUint8(1) !== 0x00) {
        throw new Error(`OTA finalize failed (status ${endResp.getUint8(1)})`);
      }
      return true;
    } catch (err) {
      if (started && this.isConnected && this.chars.ota) {
        try {
          await this.chars.ota.writeValue(new Uint8Array([0x04])); // CMD_OTA_ABORT
        } catch (_) {
          // Ignore abort errors after transport drop
        }
      }
      throw err;
    }
  }

  async getDiveCount() {
    const cmd = new Uint8Array([0x01]);
    const wait = this.waitForNotify();
    await this.chars.logCtrl.writeValue(cmd);
    const resp = await wait;
    if (resp.getUint8(0) === 0x01) {
      return resp.getUint16(1, true);
    }
    return 0;
  }

  async getDiveSummary(index) {
    const cmd = new Uint8Array([0x02, index & 0xFF, (index >> 8) & 0xFF]);
    const wait = this.waitForNotify();
    await this.chars.logCtrl.writeValue(cmd);
    const resp = await wait;
    if (resp.getUint8(0) === 0x02 && resp.getUint8(1) === 0x00) {
      return {
        diveId: resp.getUint16(2, true),
        startEpoch: Number(resp.getBigUint64(4, true)),
        maxDepthM: resp.getFloat32(12, true),
        durationMs: resp.getUint32(16, true),
        sampleCount: resp.getUint16(20, true)
      };
    }
    return null;
  }

  async downloadDive(diveId, onProgress) {
    const chunks = [];
    let offset = 0;
    let done = false;

    while (!done) {
      const cmd = new Uint8Array([
        0x03,
        diveId & 0xFF, (diveId >> 8) & 0xFF,
        offset & 0xFF, (offset >> 8) & 0xFF, (offset >> 16) & 0xFF, (offset >> 24) & 0xFF
      ]);

      const wait = this.waitForNotify(3000);
      await this.chars.logCtrl.writeValue(cmd);
      const resp = await wait;

      if (resp.getUint8(0) === 0x03) {
        const len = resp.getUint8(7);
        if (len === 0) {
          done = true;
          break;
        }
        const data = new Uint8Array(resp.buffer, resp.byteOffset + 8, len).slice();
        chunks.push(data);
        offset += len;
        if (onProgress) onProgress(offset);
      } else {
        break;
      }
    }

    // Assemble full file buffer
    const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
    const merged = new Uint8Array(totalLen);
    let cur = 0;
    for (const c of chunks) {
      merged.set(c, cur);
      cur += c.length;
    }

    return this.parseDiveBinary(merged);
  }

  parseDiveBinary(bytes) {
    if (bytes.length < 36) return null;
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    const header = {
      magic: v.getUint32(0, true),
      version: v.getUint16(4, true),
      diveId: v.getUint16(6, true),
      startEpoch: Number(v.getBigUint64(8, true)),
      timeValid: v.getUint8(16) === 1,
      surfacePressureMbar: v.getFloat32(20, true),
      sampleIntervalMs: v.getUint16(24, true),
      sampleCount: v.getUint16(26, true),
      maxDepthM: v.getFloat32(28, true),
      durationMs: v.getUint32(32, true)
    };

    const samples = [];
    let offset = 36;
    while (offset + 8 <= bytes.length) {
      samples.push({
        msOffset: v.getUint32(offset, true),
        depthM: v.getInt16(offset + 4, true) / 100.0,
        tempC: v.getInt16(offset + 6, true) / 100.0
      });
      offset += 8;
    }

    return { header, samples };
  }

  async deleteAllDives() {
    const cmd = new Uint8Array([0x04]);
    const wait = this.waitForNotify();
    await this.chars.logCtrl.writeValue(cmd);
    const resp = await wait;
    return resp.getUint8(1) === 0x00;
  }
}
