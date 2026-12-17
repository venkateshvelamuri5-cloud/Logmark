/*
 * Logmark knowledge-base store
 * ------------------------------
 * Knowledge bases used to live inside localStorage (Studio drafts, published
 * profiles, the chunk cache and the per-user cache), often in three or four
 * copies. Chromium gives localStorage only ~5-10 MB per app, so after roughly
 * 17 documents saves started failing silently and new files were dropped.
 *
 * This script must load before any page script that touches those keys. It
 * transparently moves the heavy arrays (kbChunks, kbTables, chunks) out of
 * localStorage into gzip-compressed files on disk, served by the desktop app's
 * local server (main.js, /api/kb/*), and leaves a small reference behind:
 *
 *   localStorage:  {"id":"p_1","kbChunks":"@@kbref:studio.p_1.kbChunks:3f2a9:812", ...}
 *   disk:          %APPDATA%/slm-forge/kb/studio.p_1.kbChunks.json.gz
 *
 * getItem() puts the arrays back, so every existing read and write path keeps
 * working unchanged. When the local server is not available (e.g. the web
 * build), localStorage is used directly, exactly as before.
 *
 * It also provides KBStore.exportZip / KBStore.importZip to move an assistant
 * and its knowledge base between machines as one .zip file.
 */
(function () {
  'use strict';
  if (window.KBStore) return;

  var WATCH = /^(slmforge_studio_profiles|slmforge_published_profiles|slmforge_kb_cache|slmforge_user_slms_.+)$/;
  var HEAVY = ['kbChunks', 'kbTables', 'chunks'];
  var REF_PREFIX = '@@kbref:';
  var REF_RE = /"@@kbref:([A-Za-z0-9._-]+):([a-z0-9]+):(\d+)"/g;

  var proto = Storage.prototype;
  var origGet = proto.getItem;
  var origSet = proto.setItem;
  var mem = new Map(); // blob name -> { hash, json }

  function xhr(method, url, body) {
    var x = new XMLHttpRequest();
    x.open(method, url, false); // synchronous on purpose: localStorage is synchronous
    x.setRequestHeader('X-SLM-KB', '1');
    if (body != null) x.setRequestHeader('Content-Type', 'application/json');
    x.send(body == null ? null : body);
    return x;
  }

  var available = false;
  var diskDir = '';
  try {
    if (/^https?:$/.test(location.protocol)) {
      var ping = xhr('GET', '/api/kb/ping');
      if (ping.status === 200) {
        var info = JSON.parse(ping.responseText);
        available = info && info.ok === true;
        diskDir = (info && info.dir) || '';
      }
    }
  } catch (e) { available = false; }

  function hashOf(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return str.length.toString(36) + (h >>> 0).toString(36);
  }

  function slug(s) {
    return String(s).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);
  }

  function keySlug(key) {
    if (key === 'slmforge_studio_profiles') return 'studio';
    if (key === 'slmforge_published_profiles') return 'published';
    if (key === 'slmforge_kb_cache') return 'cache';
    return 'user_' + slug(key.replace(/^slmforge_user_slms_/, '')).slice(0, 40);
  }

  function notify(kind, message) {
    try {
      window.dispatchEvent(new CustomEvent('kbstore-error', { detail: { kind: kind, message: message } }));
    } catch (e) {}
  }

  function writeBlob(name, json) {
    var hash = hashOf(json);
    var cur = mem.get(name);
    if (!cur || cur.hash !== hash) {
      var r = xhr('PUT', '/api/kb/blob/' + encodeURIComponent(name), json);
      if (r.status !== 200) {
        var msg = 'Could not save knowledge base to disk (' + r.status + ')';
        try { msg = JSON.parse(r.responseText).error || msg; } catch (e) {}
        throw new Error(msg);
      }
      mem.set(name, { hash: hash, json: json });
    }
    return hash;
  }

  function readBlob(name, hash) {
    var cur = mem.get(name);
    if (cur && cur.hash === hash) return cur.json;
    var r = xhr('GET', '/api/kb/blob/' + encodeURIComponent(name));
    if (r.status !== 200) {
      console.warn('[KBStore] Knowledge base file missing on disk:', name);
      return null;
    }
    mem.set(name, { hash: hash, json: r.responseText });
    return r.responseText;
  }

  // Move heavy arrays out of a JSON value and return the slimmed JSON string.
  function externalize(key, str) {
    if (!str || str.length < 2048) return str; // nothing worth moving
    var data;
    try { data = JSON.parse(str); } catch (e) { return str; }
    var ks = keySlug(key);
    var changed = false;

    function visit(obj, idHint, depth) {
      if (!obj || typeof obj !== 'object' || depth > 5) return;
      if (Array.isArray(obj)) {
        for (var i = 0; i < obj.length; i++) visit(obj[i], null, depth + 1);
        return;
      }
      var id = obj.id != null ? String(obj.id) : idHint;
      if (id) {
        for (var f = 0; f < HEAVY.length; f++) {
          var field = HEAVY[f];
          var arr = obj[field];
          if (Array.isArray(arr) && arr.length > 0) {
            var name = ks + '.' + slug(id) + '.' + field;
            var json = JSON.stringify(arr);
            var hash = writeBlob(name, json);
            obj[field] = REF_PREFIX + name + ':' + hash + ':' + arr.length;
            changed = true;
          }
        }
      }
      for (var k in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, k) || HEAVY.indexOf(k) !== -1) continue;
        var v = obj[k];
        if (v && typeof v === 'object') visit(v, k, depth + 1);
      }
    }

    visit(data, null, 0);
    return changed ? JSON.stringify(data) : str;
  }

  // Put heavy arrays back. Pure string splicing, so reads stay fast.
  function hydrate(str) {
    if (!str || str.indexOf(REF_PREFIX) === -1) return str;
    return str.replace(REF_RE, function (m, name, hash) {
      return readBlob(name, hash) || '[]';
    });
  }

  if (available) {
    proto.getItem = function (key) {
      var v = origGet.call(this, key);
      if (this !== window.localStorage || v == null || !WATCH.test(String(key))) return v;
      return hydrate(v);
    };

    proto.setItem = function (key, value) {
      if (this !== window.localStorage || !WATCH.test(String(key))) return origSet.call(this, key, value);
      var out;
      try {
        out = externalize(String(key), String(value));
      } catch (e) {
        console.error('[KBStore] ' + e.message);
        notify('disk', e.message);
        throw e;
      }
      try {
        return origSet.call(this, key, out);
      } catch (e) {
        notify('quota', e.message);
        throw e;
      }
    };

    // One-time migration: move knowledge bases already sitting in
    // localStorage out to disk, which frees the space immediately.
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && WATCH.test(k)) keys.push(k);
      }
      keys.forEach(function (k) {
        var raw = origGet.call(localStorage, k);
        if (raw && raw.length > 20000) {
          var slim = externalize(k, hydrate(raw));
          if (slim !== raw) origSet.call(localStorage, k, slim);
        }
      });
    } catch (e) {
      console.warn('[KBStore] Migration skipped:', e.message);
    }
  }

  // -- .zip export / import (works in the desktop app and the browser) --

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(u8) {
    var c = 0xFFFFFFFF;
    for (var i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  async function pipe(u8, stream) {
    var s = new Blob([u8]).stream().pipeThrough(stream);
    return new Uint8Array(await new Response(s).arrayBuffer());
  }

  async function makeZip(files) {
    var enc = new TextEncoder();
    var parts = [], central = [], offset = 0;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var nameB = enc.encode(f.name);
      var data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
      var crc = crc32(data);
      var comp = await pipe(data, new CompressionStream('deflate-raw'));

      var lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true);   // UTF-8 names
      lh.setUint16(8, 8, true);        // deflate
      lh.setUint16(10, 0, true);
      lh.setUint16(12, 0x21, true);    // 1980-01-01
      lh.setUint32(14, crc, true);
      lh.setUint32(18, comp.length, true);
      lh.setUint32(22, data.length, true);
      lh.setUint16(26, nameB.length, true);
      lh.setUint16(28, 0, true);
      parts.push(new Uint8Array(lh.buffer), nameB, comp);

      var ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true);
      ch.setUint16(4, 20, true);
      ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, 8, true);
      ch.setUint16(12, 0, true);
      ch.setUint16(14, 0x21, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, comp.length, true);
      ch.setUint32(24, data.length, true);
      ch.setUint16(28, nameB.length, true);
      ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), nameB);
      offset += 30 + nameB.length + comp.length;
    }
    var cdSize = central.reduce(function (s, a) { return s + a.length; }, 0);
    var end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, offset, true);
    return new Blob(parts.concat(central, [new Uint8Array(end.buffer)]), { type: 'application/zip' });
  }

  async function readZip(buf) {
    var u8 = new Uint8Array(buf), dv = new DataView(buf);
    var e = u8.length - 22;
    while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error('This is not a .zip file');
    var count = dv.getUint16(e + 10, true);
    var p = dv.getUint32(e + 16, true);
    var dec = new TextDecoder(), out = {};
    for (var i = 0; i < count; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged .zip file');
      var method = dv.getUint16(p + 10, true);
      var csize = dv.getUint32(p + 20, true);
      var nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      var lho = dv.getUint32(p + 42, true);
      var name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      var start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      var data = u8.slice(start, start + csize);
      if (method === 0) out[name] = data;
      else if (method === 8) out[name] = await pipe(data, new DecompressionStream('deflate-raw'));
      p += 46 + nlen + xlen + clen;
    }
    return out;
  }

  async function exportZip(profile) {
    var meta = {};
    Object.keys(profile).forEach(function (k) {
      if (k !== 'kbChunks' && k !== 'kbTables') meta[k] = profile[k];
    });
    var kb = { kbChunks: profile.kbChunks || [], kbTables: profile.kbTables || [] };
    var blob = await makeZip([
      { name: 'manifest.json', data: JSON.stringify({ format: 'slm-forge-assistant', version: 1, exportedAt: new Date().toISOString(), chunks: kb.kbChunks.length, files: (profile.kbFiles || []).length }, null, 2) },
      { name: 'assistant.json', data: JSON.stringify(meta, null, 2) },
      { name: 'knowledge-base.json', data: JSON.stringify(kb) },
    ]);
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = String(profile.name || 'assistant').replace(/[^A-Za-z0-9_-]+/g, '-') + '.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    return blob.size;
  }

  async function importZip(file) {
    var entries = await readZip(await file.arrayBuffer());
    var dec = new TextDecoder();
    if (!entries['assistant.json']) throw new Error('This .zip is not an Logmark assistant export');
    var p = JSON.parse(dec.decode(entries['assistant.json']));
    if (entries['knowledge-base.json']) {
      var kb = JSON.parse(dec.decode(entries['knowledge-base.json']));
      p.kbChunks = kb.kbChunks || [];
      p.kbTables = kb.kbTables || [];
    }
    return p;
  }

  window.KBStore = {
    onDisk: available,
    dir: diskDir,
    // The stored value without loading knowledge bases from disk (cheap
    // look-ups of small fields such as personas).
    getRaw: function (key) { return origGet.call(window.localStorage, key); },
    exportZip: exportZip,
    importZip: importZip,
  };
  if (available) console.log('[KBStore] Knowledge bases are stored on disk in ' + diskDir);
})();
