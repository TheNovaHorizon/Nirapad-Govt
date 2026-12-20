// CSV output for people who open it in a spreadsheet. A cell that begins with a formula character can make the
// spreadsheet run a command or fetch data when the file is opened (CSV injection). Such cells are quoted and prefixed
// with an apostrophe, so they display as text. Plain numbers, including negatives, are left exactly as they are.
const NUMBER = /^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/;
const DANGEROUS_START = /^[=+\-@\t\r]/;

export function safeCell(v) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (DANGEROUS_START.test(s) && !NUMBER.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function safeRow(values) {
  return values.map(safeCell).join(',');
}
