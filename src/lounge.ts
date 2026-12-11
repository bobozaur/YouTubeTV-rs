import { record, type PageEvent } from './protocol';

type Fields = Record<string, unknown>;
export type SystemVolume = { volume: number; muted: boolean };
type VolumeEvent = Extract<PageEvent, { type: 'volume' }>;

export function booleanValue(value: unknown): boolean | undefined {
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return undefined;
}

function numeric(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))) return;
  const result = Number(value);
  return Number.isFinite(result) ? result : undefined;
}

export function volumeIntent(fields: Fields): VolumeEvent | undefined {
  const delta = numeric(fields.delta), percent = numeric(fields.volume), muted = booleanValue(fields.muted);
  const event: VolumeEvent = { type: 'volume' };
  if (delta !== undefined && Math.abs(delta) <= 100) event.delta = delta;
  else if (fields.delta === undefined && percent !== undefined && percent >= 0 && percent <= 100) event.percent = percent;
  if (muted !== undefined) event.muted = muted;
  return Object.keys(event).length > 1 ? event : undefined;
}

/** A receiver-side snapshot includes this screen. A missing screen can mean a partial update. */
export function controllerIds(raw: unknown): string[] | undefined {
  let devices: unknown;
  try { devices = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return; }
  if (!Array.isArray(devices)) return;
  const ids = new Set<string>();
  let screen = false;
  for (const value of devices) {
    const device = record(value);
    const id = device?.id || device?.name, type = device?.type || 'REMOTE_CONTROL';
    if (typeof id !== 'string' || !id.trim() || typeof type !== 'string') return;
    if (type === 'LOUNGE_SCREEN') screen = true;
    else ids.add(id);
  }
  if (screen) return [...ids];
}

interface LoungeEvents {
  registration(codes: string[], registered: boolean): void;
  incoming(action: string, fields: Fields): void;
  outgoing(action: string, fields: URLSearchParams): void;
  disconnected(): void;
  volume(): SystemVolume | undefined;
}

const BIND = '/api/lounge/bc/bind';
const REGISTER = '/api/lounge/pairing/register_pairing_code';

// BrowserChannel numbers messages within a SID. Request order disambiguates
// handshakes finishing after a newer bind, such as a late response on reconnect.
export function observeLounge(xhr: typeof XMLHttpRequest, origin: string, events: LoungeEvents): void {
  const open = xhr.prototype.open, send = xhr.prototype.send;
  const requests = new WeakMap<XMLHttpRequest, { path: string; sid: string | null; order: number }>();
  let sequence = 0, boundOrder = 0, aid = -1;
  let sid: string | undefined;

  xhr.prototype.open = function (method: string, url: string | URL, ...rest: unknown[]) {
    Reflect.apply(open, this, [method, url, ...rest]);
    requests.delete(this);
    try {
      const target = new URL(url, origin);
      if (target.origin === origin && (target.pathname === BIND || (method.toUpperCase() === 'POST' && target.pathname === REGISTER)))
        requests.set(this, { path: target.pathname, sid: target.searchParams.get('SID'), order: ++sequence });
    } catch { /* Leave request handling to the browser. */ }
  };

  xhr.prototype.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
    const request = requests.get(this);
    if (!request) return send.call(this, body);
    if (request.path === REGISTER) {
      const form = requestForm(body);
      const codes = [form?.get('pairing_code'), form?.get('ropc')].filter((code): code is string => !!code);
      if (codes.length) this.addEventListener('loadend', () => {
        if (requests.get(this) === request)
          events.registration(codes, this.status >= 200 && this.status < 300);
      }, { once: true });
      return send.call(this, body);
    }

    let offset = 0, responseSid = request.sid, invalid = false;
    const isCurrent = () => responseSid !== null && responseSid === sid;
    const read = () => {
      if (invalid || requests.get(this) !== request || this.status !== 200 || (this.responseType && this.responseType !== 'text')) return;
      if (responseSid !== null ? !isCurrent() : request.order < boundOrder) return;
      const text = this.responseText;
      while (offset < text.length) {
        const newline = text.indexOf('\n', offset);
        if (newline === -1) return;
        const length = text.slice(offset, newline);
        if (!/^\d{1,8}$/.test(length)) { loseResponse(); return; }
        const end = newline + 1 + Number(length);
        if (end > text.length) return;
        const chunk = text.slice(newline + 1, end);
        offset = end;
        let frame: unknown;
        try { frame = JSON.parse(chunk); } catch { loseResponse(); return; }
        // A forward-channel acknowledgement contains numbers. It has no events.
        if (!Array.isArray(frame)) { loseResponse(); return; }
        for (const item of frame) {
          if (!Array.isArray(item) || !Array.isArray(item[1]) || typeof item[1][0] !== 'string'
            || !Number.isSafeInteger(item[0]) || item[0] < 0) continue;
          const [index, [action, fields]] = item;
          if (!responseSid && action === 'c' && typeof fields === 'string' && request.order >= boundOrder) {
            if (sid !== fields) {
              if (sid !== undefined) events.disconnected();
              aid = -1;
            }
            sid = responseSid = fields;
            boundOrder = request.order;
          }
          if (!isCurrent() || index <= aid) continue;
          aid = index;
          if (action === 'stop' || action === 'close') events.disconnected();
          else events.incoming(action, record(fields) ?? {});
        }
      }
    };
    const loseResponse = () => {
      invalid = true;
      if (isCurrent()) events.disconnected();
    };
    this.addEventListener('progress', read);
    this.addEventListener('loadend', () => {
      this.removeEventListener('progress', read);
      if (requests.get(this) !== request) return;
      read();
      if (this.status && this.status !== 200 && isCurrent()) events.disconnected();
    }, { once: true });
    const onNetworkError = () => { if (requests.get(this) === request && isCurrent()) events.disconnected(); };
    this.addEventListener('error', onNetworkError, { once: true });
    this.addEventListener('timeout', onNetworkError, { once: true });

    const form = requestForm(body);
    if (!form || !isCurrent()) return send.call(this, body);
    let modified = false;
    for (const [key, action] of [...form]) {
      if (!/^req\d+__sc$/.test(key)) continue;
      const prefix = key.slice(0, -3);
      const fields = new URLSearchParams();
      for (const [field, value] of form)
        if (field.startsWith(prefix)) fields.append(field.slice(prefix.length), value);
      events.outgoing(action, fields);
      const volume = action === 'onVolumeChanged' ? events.volume() : undefined;
      if (volume) {
        // Keep the receiver's native channel, offset and request sequencing.
        form.set(prefix + 'volume', String(Math.min(100, volume.volume)));
        form.set(prefix + 'muted', String(volume.muted));
        modified = true;
      }
    }
    return send.call(this, modified ? form.toString() : body);
  };
}

function requestForm(body?: Document | XMLHttpRequestBodyInit | null): URLSearchParams | undefined {
  if (typeof body === 'string' || body instanceof URLSearchParams) return new URLSearchParams(body);
}
