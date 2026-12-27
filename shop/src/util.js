export class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(s);
export const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const put = (v) => (v === null || v === undefined || v === false || v === true ? '' : v instanceof Raw ? v.s : Array.isArray(v) ? v.map(put).join('') : esc(v));
// Alles, was eingesetzt wird, wird automatisch maskiert (Schutz vor eingeschleustem Code).
export const html = (parts, ...vals) => new Raw(parts.reduce((a, p, i) => a + put(vals[i - 1]) + p));

export const str = (v, max = 200) => (typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '');
export const int = (v, min, max) => {
  const n = /^-?\d{1,9}$/.test(str(v)) ? Number(str(v)) : NaN;
  return n >= min && n <= max ? n : null;
};
export const isEmail = (s) => s.length <= 200 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/.test(s);
export const euro = (c) => new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(c / 100);
export const parseEuro = (v) => {
  const m = /^(\d{1,5})(?:[.,](\d{1,2}))?$/.exec(str(v).replace(/\s*€$/, ''));
  return m ? Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0')) : null;
};
export const euroInput = (c) => (c / 100).toFixed(2).replace('.', ',');
export const date = (ms) => new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium' }).format(ms);
export const dateTime = (ms) => new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(ms) + ' Uhr';
export const fail = (status, message) => Object.assign(new Error(message), { status, expose: true });
