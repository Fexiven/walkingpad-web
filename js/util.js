export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const hex = (bytes) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');

/** DataView (from a GATT notification) -> Uint8Array copy. */
export const toBytes = (view) =>
  new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Round to one decimal, avoiding 2.9999999 style artefacts. */
export const round1 = (v) => Math.round(v * 10) / 10;

/** Write with or without response, depending on what the characteristic supports. */
export async function writeChar(char, bytes) {
  const p = char.properties || {};
  if (p.write || !p.writeWithoutResponse) return char.writeValueWithResponse(bytes);
  return char.writeValueWithoutResponse(bytes);
}

/** Base class shared by the protocol drivers. */
export class Pad extends EventTarget {
  constructor(device) {
    super();
    this.device = device;
    this.name = device.name || 'Unknown device';
    this.closed = false;
    this.status = null;
    this._onGattDisconnect = () => {
      if (this.closed) return;
      this.closed = true;
      this.cleanup();
      this.emit('disconnected');
    };
    device.addEventListener('gattserverdisconnected', this._onGattDisconnect);
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  log(dir, bytes, note = '', quiet = false) {
    this.emit('log', { dir, bytes, note, quiet, t: Date.now() });
  }

  setStatus(status) {
    this.status = status;
    this.emit('status', status);
  }

  /** Subclasses stop timers here. */
  cleanup() {}

  disconnect() {
    if (this.closed) return;
    this.closed = true;
    this.cleanup();
    this.device.removeEventListener('gattserverdisconnected', this._onGattDisconnect);
    try {
      this.device.gatt.disconnect();
    } catch {
      /* already gone */
    }
    this.emit('disconnected');
  }
}
