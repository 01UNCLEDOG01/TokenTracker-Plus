'use strict';

const { OfficialAccountError, ERROR_CATEGORIES } = require('./errors');

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Minimal recursive-descent JSON parser that preserves integer literals outside
 * Number.MAX_SAFE_INTEGER as BigInt instead of silently rounding them.
 * Non-integer numbers use ordinary IEEE-754 parsing.
 */
function parseLosslessJson(text) {
  if (typeof text !== 'string') {
    throw new OfficialAccountError(ERROR_CATEGORIES.INVALID_JSON, 'JSON input must be a string');
  }
  let i = 0;
  const len = text.length;

  const fail = () => {
    throw new OfficialAccountError(ERROR_CATEGORIES.INVALID_JSON, 'Invalid JSON');
  };

  const skipWs = () => {
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i += 1;
      else break;
    }
  };

  const parseString = () => {
    const start = i;
    if (text[i] !== '"') fail();
    i += 1;
    while (i < len) {
      const ch = text[i];
      if (ch === '"') {
        i += 1;
        const raw = text.slice(start, i);
        try {
          return JSON.parse(raw);
        } catch (_) {
          fail();
        }
      }
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') fail();
      i += 1;
    }
    fail();
  };

  const parseNumber = () => {
    const start = i;
    const rest = text.slice(i);
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(rest);
    if (!m) fail();
    i += m[0].length;
    if (m[2] || m[3]) {
      const n = Number(m[0]);
      if (!Number.isFinite(n)) fail();
      return n;
    }
    if (m[0].length > 400) fail();
    const big = BigInt(m[0]);
    if (big > MAX_SAFE || big < MIN_SAFE) return big;
    return Number(m[0]);
  };

  const parseValue = () => {
    skipWs();
    if (i >= len) fail();
    const ch = text[i];
    if (ch === '{') {
      i += 1;
      const obj = {};
      skipWs();
      if (text[i] === '}') {
        i += 1;
        return obj;
      }
      for (;;) {
        skipWs();
        if (text[i] !== '"') fail();
        const key = parseString();
        skipWs();
        if (text[i] !== ':') fail();
        i += 1;
        const value = parseValue();
        Object.defineProperty(obj, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true
        });
        skipWs();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        if (text[i] === '}') {
          i += 1;
          return obj;
        }
        fail();
      }
    }
    if (ch === '[') {
      i += 1;
      const arr = [];
      skipWs();
      if (text[i] === ']') {
        i += 1;
        return arr;
      }
      for (;;) {
        arr.push(parseValue());
        skipWs();
        if (text[i] === ',') {
          i += 1;
          continue;
        }
        if (text[i] === ']') {
          i += 1;
          return arr;
        }
        fail();
      }
    }
    if (ch === '"') return parseString();
    if (ch === 't' && text.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (ch === 'f' && text.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (ch === 'n' && text.startsWith('null', i)) {
      i += 4;
      return null;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber();
    fail();
  };

  const value = parseValue();
  skipWs();
  if (i !== len) fail();
  return value;
}

/**
 * Deterministic JSON serialization used only for content hashing. BigInt is
 * rendered as an unquoted integer token; the hashed snapshot itself stores
 * token values as decimal strings.
 */
function canonicalStringify(value) {
  if (value === null) return 'null';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(value);
  }
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalStringify(v))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
  }
  return 'null';
}

module.exports = { parseLosslessJson, canonicalStringify };