// Windows PowerShell 5.1 saves output redirected with > as UTF-16, and Excel
// calls the same encoding Unicode Text. The mark at the start tells which it is.
export function fileText(bytes) {
  const view = new Uint8Array(bytes);
  const mark = view[0] << 8 | view[1];
  return new TextDecoder(mark === 0xfffe ? 'utf-16le' : mark === 0xfeff ? 'utf-16be' : 'utf-8').decode(view);
}

// JSON.parse accepts duplicate keys, including spellings that differ only by
// escaping. Check them before parsing and bound allocation on malformed files.
// V2's deepest structure has six containers. Even 26,003 postings plus every
// receipt, command and catalog entry use fewer than 600,000 separators.
export function parseAuditJson(raw) {
  const stack = [];
  let separators = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"') {
      const start = i;
      let escaped = false;
      for (i++; i < raw.length && raw[i] !== '"'; i++) {
        if (raw[i] === '\\') { escaped = true; i++; }
      }
      if (i >= raw.length) throw new Error('Incomplete string in audit JSON.');
      let next = i + 1;
      while (' \t\r\n'.includes(raw[next]) && next < raw.length) next++;
      if (raw[next] === ':') {
        const keys = stack.at(-1);
        if (!(keys instanceof Set)) throw new Error('Invalid audit object.');
        // The longest V2 key fits even if every code unit is escaped.
        if (i - start > 180 || keys.size >= 24) throw new Error('Unexpected audit object fields.');
        const key = escaped ? JSON.parse(raw.slice(start, i + 1)) : raw.slice(start + 1, i);
        if (keys.has(key)) throw new Error('Duplicate property in audit JSON.');
        keys.add(key);
      }
    } else if (c === '{' || c === '[') {
      if (stack.length >= 12) throw new Error('Audit nesting exceeds the schema limit.');
      stack.push(c === '{' ? new Set() : null);
    } else if (c === '}' || c === ']') {
      if (!stack.length || (stack.pop() === null) !== (c === ']')) throw new Error('Invalid audit JSON structure.');
    } else if (c === ',' && ++separators > 600_000) {
      throw new Error('Audit contains too many fields or values.');
    }
  }
  if (stack.length) throw new Error('Incomplete audit JSON.');
  return JSON.parse(raw);
}

// The expected side comes from a bounded model or a replay-validated event.
export function sameValue(actual, expected) {
  if (actual === expected) return true;
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object') return false;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length &&
      expected.every((value, i) => sameValue(actual[i], value));
  }
  if (Array.isArray(actual)) return false;
  const keys = Object.keys(expected);
  return Object.keys(actual).length === keys.length &&
    keys.every(k => Object.hasOwn(actual, k) && sameValue(actual[k], expected[k]));
}
