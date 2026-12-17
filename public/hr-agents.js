// HR Ops agents that run entirely in code on this computer (no model, no
// network): Letter Batch, Monthly HR Dashboard Deck, Interview Invites, HR Data
// Quality Checker and Exit Pack. Each takes the chat's spreadsheet and the
// user's request and returns a summary for the chat plus files to download.
// Every number, name and date comes from the spreadsheet, never from a model.
(function () {
  // ── Helpers ────────────────────────────────────────────────────────────────
  const norm = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const blank = v => v === '' || v === null || v === undefined || (typeof v === 'string' && !v.trim());
  const today = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
  const DAY = 86400000;

  // First header matching any alias (exact word match first, then "contains").
  function col(headers, aliases) {
    const hs = headers.map(h => [h, norm(h)]);
    for (const a of aliases) { const f = hs.find(([, n]) => n === a); if (f) return f[0]; }
    for (const a of aliases) { const f = hs.find(([, n]) => (' ' + n + ' ').includes(' ' + a + ' ')); if (f) return f[0]; }
    return null;
  }

  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
  // Dates as the spreadsheet reader gives them (YYYY-MM-DD) or as people type
  // them (13/10/2026, 13-Oct-2026, 13 October 2026). Day-first, as in India.
  function toDate(v) {
    if (v instanceof Date) return isNaN(v) ? null : new Date(v.getFullYear(), v.getMonth(), v.getDate());
    if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + v * DAY);
    const s = String(v == null ? '' : v).trim();
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
    m = s.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})$/);
    if (m) return new Date(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2] - 1, +m[1]);
    m = s.match(/^(\d{1,2})[\s-]+([a-z]{3,9})[\s,-]+(\d{4})$/i);
    if (m && MONTHS[m[2].slice(0, 4).toLowerCase()] !== undefined) return new Date(+m[3], MONTHS[m[2].slice(0, 4).toLowerCase()], +m[1]);
    if (m && MONTHS[m[2].slice(0, 3).toLowerCase()] !== undefined) return new Date(+m[3], MONTHS[m[2].slice(0, 3).toLowerCase()], +m[1]);
    return null;
  }
  const fmtDate = d => d ? d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' }) : '';
  const isoDate = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const num = v => {
    if (typeof v === 'number') return v;
    const s = String(v == null ? '' : v).replace(/[₹,\s]/g, '').replace(/^rs\.?/i, '').replace(/inr/i, '');
    return /^-?\d+(\.\d+)?$/.test(s) ? parseFloat(s) : null;
  };
  const inr = n => '₹' + Math.round(n).toLocaleString('en-IN');
  const firstName = n => String(n || '').trim().split(/\s+/)[0] || 'there';
  const safeFile = s => String(s || 'file').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'file';

  function profile() {
    const get = k => { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } };
    return {
      name: get('slmforge_profile_name'),
      company: get('slmforge_profile_company'),
      address: get('slmforge_profile_address'),
    };
  }

  // Rows the request names, by any cell value ("EMP245", "Hyderabad", "Vikram
  // Rao") or by a person's first name ("for Nikhil and Pooja"); all rows if none.
  function pickRows(rows, text) {
    const t = ' ' + norm(text) + ' ';
    const has = w => t.includes(' ' + w + ' ');
    const named = rows.filter(r => Object.values(r).some(v => {
      const n = norm(v);
      if (n.length >= 4 && /[a-z]/.test(n) && has(n)) return true;
      const words = n.split(' ');
      return typeof v === 'string' && !/[@\d]/.test(v) && words.length >= 2 && words.length <= 4 && words[0].length >= 3 && has(words[0]);
    }));
    return named.length ? named : rows;
  }

  // ── Word, zip and email-draft builders ─────────────────────────────────────
  async function imageForDoc(dataUrl, maxW) {
    if (!dataUrl) return null;
    const img = await new Promise(res => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = dataUrl; });
    if (!img) return null;
    const bytes = Uint8Array.from(atob(dataUrl.split(',')[1]), c => c.charCodeAt(0));
    const w = Math.min(maxW, img.naturalWidth || maxW);
    return { data: bytes, w, h: Math.round(w * (img.naturalHeight || 1) / (img.naturalWidth || 1)) };
  }

  // A letter on the company's letterhead (Profile → Reference Documents) when set.
  async function letterDoc(o) {
    const D = window.docx;
    const P = (text, opt) => new D.Paragraph(Object.assign({ spacing: { after: 160 }, children: [new D.TextRun({ text, size: 22, font: 'Calibri' })] }, opt || {}));
    const bold = (text, size) => new D.Paragraph({ spacing: { after: 80 }, children: [new D.TextRun({ text, bold: true, size: size || 22, font: 'Calibri' })] });
    const lh = window.getRefDocByCategory ? window.getRefDocByCategory('Letterhead') : null;
    const sig = window.getRefDocByCategory ? window.getRefDocByCategory('Signature') : null;
    const lhImg = lh && /^data:image\//.test(lh.dataUrl) ? await imageForDoc(lh.dataUrl, 600) : null;
    const sigImg = sig && /^data:image\//.test(sig.dataUrl) ? await imageForDoc(sig.dataUrl, 140) : null;
    const pr = profile();
    const head = lhImg
      ? [new D.Paragraph({ children: [new D.ImageRun({ data: lhImg.data, transformation: { width: lhImg.w, height: lhImg.h } })] })]
      : [bold(pr.company || '[Company name]', 30), ...(pr.address ? [P(pr.address, { spacing: { after: 240 } })] : [])];
    const children = [
      ...head,
      P('Date: ' + fmtDate(today())),
      ...(o.ref ? [P('Ref: ' + o.ref)] : []),
      ...o.to.map((l, i) => i === 0 ? bold(l) : P(l, { spacing: { after: 40 } })),
      new D.Paragraph({ spacing: { before: 200, after: 200 }, children: [new D.TextRun({ text: 'Subject: ' + o.subject, bold: true, size: 22, font: 'Calibri' })] }),
      ...o.paras.map(t => P(t)),
      P(o.closing || 'Yours sincerely,', { spacing: { before: 240, after: 80 } }),
      ...(sigImg ? [new D.Paragraph({ children: [new D.ImageRun({ data: sigImg.data, transformation: { width: sigImg.w, height: sigImg.h } })] })] : []),
      bold(pr.name || '[Authorised signatory]'),
      P('Human Resources' + (pr.company ? ', ' + pr.company : '')),
      ...(o.after || []).map(t => t === '---' ? new D.Paragraph({ children: [new D.PageBreak()] }) : P(t)),
    ];
    return D.Packer.toBlob(new D.Document({ sections: [{ properties: {}, children }] }));
  }

  async function checklistDoc(title, intro, rows) {
    const D = window.docx;
    const cell = (t, b) => new D.TableCell({ children: [new D.Paragraph({ children: [new D.TextRun({ text: t, bold: !!b, size: 20, font: 'Calibri' })] })] });
    const table = new D.Table({
      width: { size: 100, type: D.WidthType.PERCENTAGE },
      rows: [new D.TableRow({ children: ['#', 'Item', 'Owner', 'Done'].map(h => cell(h, true)) })]
        .concat(rows.map((r, i) => new D.TableRow({ children: [cell(String(i + 1)), cell(r[0]), cell(r[1]), cell('☐')] }))),
    });
    const pr = profile();
    return D.Packer.toBlob(new D.Document({ sections: [{ children: [
      new D.Paragraph({ children: [new D.TextRun({ text: title, bold: true, size: 30, font: 'Calibri' })] }),
      new D.Paragraph({ spacing: { after: 200 }, children: [new D.TextRun({ text: intro + (pr.company ? ' · ' + pr.company : ''), size: 20, font: 'Calibri', color: '555555' })] }),
      table,
    ] }] }));
  }

  async function blobToBase64(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(s).replace(/.{76}/g, '$&\r\n');
  }

  // An unsent email (.eml with X-Unsent): opens as a draft in Outlook (classic
  // or new) and most mail apps, with the attachments in place. Nothing is sent.
  async function emlDraft(o) {
    const b = 'slmforge_' + Math.random().toString(36).slice(2);
    const ascii = s => String(s).replace(/[–—]/g, '-').replace(/[^\x20-\x7E]/g, '');
    let out = 'X-Unsent: 1\r\nTo: ' + ascii(o.to) + '\r\n' + (o.cc ? 'Cc: ' + ascii(o.cc) + '\r\n' : '') +
      'Subject: ' + ascii(o.subject) + '\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="' + b + '"\r\n\r\n' +
      '--' + b + '\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n' + o.body.replace(/\n/g, '\r\n') + '\r\n';
    for (const a of o.attachments || []) {
      out += '--' + b + '\r\nContent-Type: ' + a.type + '; name="' + ascii(a.name) + '"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="' + ascii(a.name) + '"\r\n\r\n' + await blobToBase64(a.blob) + '\r\n';
    }
    return new Blob([out + '--' + b + '--\r\n'], { type: 'message/rfc822' });
  }

  async function zip(entries) {
    const z = new window.JSZip();
    for (const [path, blob] of entries) z.file(path, blob);
    return z.generateAsync({ type: 'blob' });
  }

  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const table = (heads, rows) => '<div style="overflow-x:auto;margin:8px 0"><table style="border-collapse:collapse;font-size:12px;min-width:100%"><thead><tr>' +
    heads.map(h => '<th style="text-align:left;padding:6px 10px;border-bottom:2px solid var(--border);white-space:nowrap">' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' +
    rows.map(r => '<tr>' + r.map(c => '<td style="padding:6px 10px;border-bottom:1px solid var(--border);vertical-align:top">' + (c && c.html ? c.html : esc(c)) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
  const warn = t => ({ html: '<span style="color:var(--amber,#b45309)">' + esc(t) + '</span>' });
  const ok = t => ({ html: '<span style="color:var(--accent)">' + esc(t) + '</span>' });

  function needSheet(what, columns) {
    return {
      title: 'Attach a spreadsheet to start',
      html: '<p>Attach ' + esc(what) + ' (Excel or CSV) with the 📎 button, then ask again.</p><p style="color:var(--text3);font-size:12px">Columns I look for: ' + esc(columns.join(', ')) + '.</p>',
      files: [],
      historyText: 'Asked the user to attach ' + what + '.',
    };
  }

  // ── 1. Letter Batch ────────────────────────────────────────────────────────
  const LETTER_TYPES = [
    ['experience', /\bexperience (letter|certificate)|\bexperience\b/i],
    ['relieving', /\brelieving\b|\brelieve\b/i],
    ['confirmation', /\bconfirm(ation)?\b/i],
    ['appointment', /\bappointment\b/i],
    ['offer', /\boffer\b/i],
  ];

  function buildLetter(type, r, c) {
    const v = k => (c[k] && !blank(r[c[k]])) ? String(r[c[k]]).trim() : null;
    const missing = [];
    const need = (k, label) => v(k) || (missing.push(label), '[' + label + ']');
    const name = need('name', 'Name');
    const des = need('designation', 'Designation');
    const date = k => { const d = toDate(r[c[k]]); return d ? fmtDate(d) : null; };
    const ctcN = c.ctc ? num(r[c.ctc]) : null;
    let subject, paras, after = [];
    if (type === 'offer' || type === 'appointment') {
      const doj = date('doj') || (missing.push('Joining date'), '[Joining date]');
      const dept = v('department'), loc = v('location'), mgr = v('manager');
      const ctc = ctcN != null ? inr(ctcN) : (missing.push('Annual CTC'), '[Annual CTC]');
      const prob = c.probation && num(r[c.probation]) != null ? num(r[c.probation]) : null;
      subject = (type === 'offer' ? 'Offer of employment - ' : 'Letter of appointment - ') + des;
      paras = [
        'Dear ' + firstName(name) + ',',
        (type === 'offer' ? 'We are pleased to offer you the position of ' : 'We are pleased to appoint you as ') + des +
          (dept ? ' in our ' + dept + ' team' : '') + (loc ? ', based in ' + loc : '') + (mgr ? ', reporting to ' + mgr : '') + '.',
        'Your date of joining will be ' + doj + '. Your annual cost to company (CTC) will be ' + ctc + '. The detailed salary structure will be shared with you separately.',
        ...(prob ? ['You will be on probation for ' + prob + ' months from your date of joining.'] : []),
        'This ' + (type === 'offer' ? 'offer' : 'appointment') + ' is subject to satisfactory background verification and to your submitting the documents listed in the joining checklist.',
        type === 'offer' ? 'Please sign and return a copy of this letter to confirm your acceptance.' : 'We look forward to working with you.',
      ];
      if (type === 'offer') after = ['---', 'ACCEPTANCE', 'I accept the offer of employment on the terms stated above.', 'Name: ' + name, 'Signature: ______________________     Date: ______________'];
    } else if (type === 'confirmation') {
      const cd = date('confirmation') || date('probationEnd') || (missing.push('Confirmation date'), '[Confirmation date]');
      subject = 'Confirmation of employment';
      paras = ['Dear ' + firstName(name) + ',',
        'We are pleased to confirm your employment as ' + des + ' with effect from ' + cd + ', following the successful completion of your probation period.',
        'All other terms and conditions of your employment remain unchanged.',
        'We thank you for your contribution and wish you continued success.'];
    } else if (type === 'relieving') {
      const lwd = date('lwd') || (missing.push('Last working day'), '[Last working day]');
      const eid = v('id');
      subject = 'Relieving letter';
      paras = ['Dear ' + firstName(name) + ',',
        'This is to confirm that your resignation has been accepted and that you are relieved of your duties as ' + des + (eid ? ' (Employee ID ' + eid + ')' : '') + ' with effect from the close of business on ' + lwd + '.',
        'Your full and final settlement will be processed as per company policy.',
        'We thank you for your contributions and wish you the very best in your future endeavours.'];
    } else {
      const doj = date('doj') || (missing.push('Date of joining'), '[Date of joining]');
      const lwd = date('lwd') || (missing.push('Last working day'), '[Last working day]');
      const dept = v('department');
      subject = 'Experience letter';
      paras = ['To whomsoever it may concern,',
        'This is to certify that ' + name + ' was employed with us from ' + doj + ' to ' + lwd + '. During this period, they worked as ' + des + (dept ? ' in the ' + dept + ' department' : '') + '.',
        'We wish them success in their future career.'];
    }
    const to = type === 'experience' ? [] : [name, ...(v('location') && (type === 'offer' || type === 'appointment') ? [v('location')] : [])];
    return { name, subject, paras, after, to, missing, closing: type === 'experience' ? 'For and on behalf of the company,' : 'Yours sincerely,' };
  }

  function letterColumns(headers) {
    return {
      name: col(headers, ['candidate name', 'employee name', 'name', 'full name', 'candidate']),
      email: col(headers, ['email', 'email id', 'e mail', 'mail']),
      designation: col(headers, ['designation', 'position', 'role', 'job title', 'title']),
      department: col(headers, ['department', 'dept', 'team', 'function']),
      location: col(headers, ['location', 'work location', 'office', 'city']),
      manager: col(headers, ['reporting manager', 'manager', 'reports to']),
      doj: col(headers, ['joining date', 'date of joining', 'doj', 'start date']),
      ctc: col(headers, ['annual ctc', 'ctc', 'annual ctc inr', 'salary', 'package']),
      probation: col(headers, ['probation months', 'probation']),
      confirmation: col(headers, ['confirmation date', 'confirmation']),
      probationEnd: col(headers, ['probation end date', 'probation end']),
      lwd: col(headers, ['last working day', 'lwd', 'last day', 'relieving date', 'exit date']),
      id: col(headers, ['employee id', 'emp id', 'id', 'employee code', 'emp code']),
    };
  }

  async function letterBatch(ctx) {
    if (!ctx.sheet) return needSheet('the joiners or employees spreadsheet', ['Name', 'Email', 'Designation', 'Department', 'Location', 'Reporting Manager', 'Joining Date', 'Annual CTC', 'Probation (months)']);
    const type = (LETTER_TYPES.find(([, re]) => re.test(ctx.text)) || ['offer'])[0];
    const c = letterColumns(ctx.sheet.headers);
    const rows = pickRows(ctx.sheet.fullDataset, ctx.text).filter(r => c.name && !blank(r[c.name]));
    const entries = [], out = [];
    const label = { offer: 'Offer letter', appointment: 'Appointment letter', confirmation: 'Confirmation letter', relieving: 'Relieving letter', experience: 'Experience letter' }[type];
    let n = 0;
    for (const r of rows) {
      const L = buildLetter(type, r, c);
      const doc = await letterDoc({ ref: type.toUpperCase().slice(0, 3) + '/' + today().getFullYear() + '/' + String(++n).padStart(3, '0'), to: L.to, subject: L.subject, paras: L.paras, closing: L.closing, after: L.after });
      const fname = safeFile(label + ' - ' + L.name) + '.docx';
      entries.push(['Letters/' + fname, doc]);
      const email = c.email ? String(r[c.email] || '').trim() : '';
      if (email) {
        entries.push(['Email drafts/' + safeFile(L.name) + '.eml', await emlDraft({
          to: L.name + ' <' + email + '>', subject: L.subject,
          body: 'Dear ' + firstName(L.name) + ',\n\nPlease find attached your ' + label.toLowerCase() + '.\n\nRegards,\n' + (profile().name || 'HR Team'),
          attachments: [{ name: fname, type: DOCX, blob: doc }],
        })]);
      }
      out.push([L.name, c.designation ? r[c.designation] || '' : '', email ? ok('Draft ready') : warn('No email'), L.missing.length ? warn('Missing: ' + L.missing.join(', ')) : ok('Complete')]);
    }
    if (!rows.length) return { title: 'No rows to process', html: '<p>I could not find a Name column with values in ' + esc(ctx.sheet.name) + '.</p>', files: [], historyText: 'No letters created: no names found.' };
    const zipBlob = await zip(entries);
    const missingCount = out.filter(r => r[3].html && r[3].html.includes('Missing')).length;
    return {
      title: label + 's: ' + rows.length + ' created',
      html: '<p>Created <b>' + rows.length + ' ' + esc(label.toLowerCase()) + (rows.length === 1 ? '' : 's') + '</b> from <b>' + esc(ctx.sheet.name) + '</b>, each with an email draft (opens in Outlook as an unsent message with the letter attached). Nothing has been sent.</p>' +
        table(['Name', 'Designation', 'Email draft', 'Letter'], out) +
        (missingCount ? '<p style="font-size:12px;color:var(--text3)">Letters with missing details have [placeholders] to fill in before sending.</p>' : '') +
        '<p style="font-size:12px;color:var(--text3)">Letterhead and signature come from Profile → Reference Documents when you have added them.</p>',
      files: [{ name: safeFile(label + 's ' + isoDate(today())) + '.zip', blob: zipBlob, label: 'Download letters + email drafts (.zip)' }],
      historyText: 'Created ' + rows.length + ' ' + label.toLowerCase() + 's for: ' + rows.map(r => r[c.name]).join(', ') + '.',
    };
  }

  // ── 2. Monthly HR Dashboard Deck ───────────────────────────────────────────
  function dashboardFigures(sheet, asOf) {
    const h = sheet.headers;
    const c = {
      dept: col(h, ['department', 'dept', 'team', 'function']),
      loc: col(h, ['location', 'office', 'city', 'work location']),
      gender: col(h, ['gender', 'sex']),
      status: col(h, ['status', 'employment status']),
      doj: col(h, ['date of joining', 'joining date', 'doj', 'start date']),
      exit: col(h, ['exit date', 'last working day', 'lwd', 'date of exit', 'relieving date']),
      exitType: col(h, ['exit type', 'separation type', 'attrition type']),
    };
    const rows = sheet.fullDataset.map(r => ({
      dept: c.dept ? String(r[c.dept] || '').trim() || 'Unassigned' : 'All',
      loc: c.loc ? String(r[c.loc] || '').trim() : '',
      gender: c.gender ? String(r[c.gender] || '').trim() : '',
      doj: c.doj ? toDate(r[c.doj]) : null,
      exit: c.exit ? toDate(r[c.exit]) : null,
      exited: c.status ? /exit|left|resign|terminat|inactive|separat/i.test(String(r[c.status] || '')) : false,
      exitType: c.exitType ? String(r[c.exitType] || '').trim() : '',
    }));
    rows.forEach(r => { if (r.exit && r.exit <= asOf) r.exited = true; });
    const activeAt = d => rows.filter(r => (!r.doj || r.doj <= d) && !(r.exit && r.exit <= d) && !(r.exited && !r.exit));
    const start = new Date(asOf); start.setFullYear(start.getFullYear() - 1);
    const active = rows.filter(r => !r.exited);
    const exits12 = rows.filter(r => r.exit && r.exit > start && r.exit <= asOf);
    const joins12 = rows.filter(r => r.doj && r.doj > start && r.doj <= asOf);
    const startHC = activeAt(start).length;
    const avgHC = (startHC + active.length) / 2;
    const count = (list, key) => { const m = {}; list.forEach(r => { const k = r[key] || 'Not given'; m[k] = (m[k] || 0) + 1; }); return Object.entries(m).sort((a, b) => b[1] - a[1]); };
    const months = [];
    for (let i = 5; i >= 0; i--) {
      const m0 = new Date(asOf.getFullYear(), asOf.getMonth() - i, 1), m1 = new Date(asOf.getFullYear(), asOf.getMonth() - i + 1, 1);
      months.push({ label: m0.toLocaleDateString('en-IN', { month: 'short', year: '2-digit' }), joins: rows.filter(r => r.doj && r.doj >= m0 && r.doj < m1).length, exits: rows.filter(r => r.exit && r.exit >= m0 && r.exit < m1).length });
    }
    const depts = [...new Set(rows.map(r => r.dept))].sort();
    const byDept = depts.map(d => {
      const a = active.filter(r => r.dept === d).length;
      const s = activeAt(start).filter(r => r.dept === d).length;
      const e = exits12.filter(r => r.dept === d).length;
      const avg = (a + s) / 2;
      return { dept: d, active: a, exits: e, avg, rate: avg ? e / avg * 100 : 0 };
    }).sort((x, y) => y.active - x.active);
    return {
      c, total: rows.length, active: active.length, exits12: exits12.length, joins12: joins12.length,
      voluntary: exits12.filter(r => /volunt/i.test(r.exitType) && !/invol/i.test(r.exitType)).length,
      startHC, avgHC, attrition: avgHC ? exits12.length / avgHC * 100 : 0,
      byDept, byLoc: c.loc ? count(active, 'loc') : [], byGender: c.gender ? count(active, 'gender') : [], months,
    };
  }

  async function dashboardDeck(ctx) {
    if (!ctx.sheet) return needSheet('the HR tracker', ['Employee ID', 'Name', 'Department', 'Location', 'Gender', 'Date of Joining', 'Status', 'Exit Date', 'Exit Type']);
    const asOf = today();
    const F = dashboardFigures(ctx.sheet, asOf);
    if (!F.c.doj && !F.c.status && !F.c.exit) return { title: 'Not an HR tracker', html: '<p>' + esc(ctx.sheet.name) + ' has no joining date, exit date or status column, so I cannot work out headcount or attrition.</p>', files: [], historyText: 'Dashboard not created: no joining/exit/status columns.' };
    const pct = x => (Math.round(x * 10) / 10).toFixed(1) + '%';
    const topDept = F.byDept[0];
    const worst = F.byDept.filter(d => d.exits > 0).sort((a, b) => b.rate - a.rate)[0];
    const net = F.joins12 - F.exits12;
    const obs = [
      'Active headcount is ' + F.active + ', with ' + F.joins12 + ' joiners and ' + F.exits12 + ' exits in the last 12 months (net ' + (net >= 0 ? '+' : '') + net + ').',
      '12-month attrition is ' + pct(F.attrition) + ' (exits divided by the average of the headcount 12 months ago, ' + F.startHC + ', and today, ' + F.active + ').',
      ...(topDept ? [topDept.dept + ' is the largest department with ' + topDept.active + ' active employees.'] : []),
      ...(worst ? [worst.dept + ' has the highest attrition: ' + worst.exits + ' exit' + (worst.exits === 1 ? '' : 's') + ', ' + pct(worst.rate) + '.'] : []),
      ...(F.c.exitType && F.exits12 ? [F.voluntary + ' of the ' + F.exits12 + ' exits were voluntary.'] : []),
    ];

    const PptxGen = window.PptxGenJS || window.pptxgen; // the bundled build registers PptxGenJS
    const pptx = new PptxGen();
    pptx.layout = 'LAYOUT_WIDE';
    const TEAL = '00807F', INK = '1F2D2D', MUTED = '5A7476';
    const pr = profile();
    const title = (s, t) => { s.addText(t, { x: 0.5, y: 0.3, w: 12.3, h: 0.7, fontSize: 26, bold: true, color: INK, fontFace: 'Calibri' }); s.addShape(pptx.ShapeType.rect, { x: 0.5, y: 1.0, w: 1.2, h: 0.06, fill: { color: TEAL }, line: { color: TEAL } }); };
    const foot = s => s.addText('Source: ' + ctx.sheet.name + ' (' + F.total + ' rows) · calculated from every row · as of ' + fmtDate(asOf), { x: 0.5, y: 7.0, w: 12.3, h: 0.3, fontSize: 10, color: MUTED, fontFace: 'Calibri' });

    let s = pptx.addSlide();
    s.background = { color: TEAL };
    s.addText('HR Dashboard', { x: 0.7, y: 2.3, w: 12, h: 1.2, fontSize: 48, bold: true, color: 'FFFFFF', fontFace: 'Calibri' });
    s.addText((pr.company ? pr.company + ' · ' : '') + 'As of ' + fmtDate(asOf), { x: 0.7, y: 3.5, w: 12, h: 0.6, fontSize: 20, color: 'E6F4F3', fontFace: 'Calibri' });
    s.addText('Source: ' + ctx.sheet.name + ' · every figure calculated from all ' + F.total + ' rows', { x: 0.7, y: 6.6, w: 12, h: 0.4, fontSize: 12, color: 'E6F4F3', fontFace: 'Calibri' });

    s = pptx.addSlide(); title(s, 'At a glance');
    [['Active headcount', String(F.active)], ['Joiners (12 months)', String(F.joins12)], ['Exits (12 months)', String(F.exits12)], ['Attrition (12 months)', pct(F.attrition)]].forEach(([k, v], i) => {
      const x = 0.5 + i * 3.1;
      s.addShape(pptx.ShapeType.roundRect, { x, y: 1.6, w: 2.9, h: 2.2, fill: { color: 'F2F7F7' }, line: { color: 'D2DFDF' }, rectRadius: 0.1 });
      s.addText(v, { x, y: 1.9, w: 2.9, h: 1.0, fontSize: 40, bold: true, color: TEAL, align: 'center', fontFace: 'Calibri' });
      s.addText(k, { x, y: 2.9, w: 2.9, h: 0.6, fontSize: 14, color: MUTED, align: 'center', fontFace: 'Calibri' });
    });
    s.addText(obs.slice(0, 2).map(t => ({ text: t, options: { bullet: true } })), { x: 0.5, y: 4.3, w: 12.3, h: 2.3, fontSize: 16, color: INK, fontFace: 'Calibri', paraSpaceAfter: 8 });
    foot(s);

    if (F.c.dept) {
      s = pptx.addSlide(); title(s, 'Active headcount by department');
      s.addChart(pptx.ChartType.bar, [{ name: 'Active', labels: F.byDept.map(d => d.dept), values: F.byDept.map(d => d.active) }],
        { x: 0.5, y: 1.3, w: 12.3, h: 5.5, barDir: 'bar', chartColors: [TEAL], showValue: true, dataLabelColor: INK, catAxisLabelFontSize: 13, valAxisHidden: true, valGridLine: { style: 'none' } });
      foot(s);
    }

    s = pptx.addSlide(); title(s, 'Joiners and exits, last 6 months');
    s.addChart(pptx.ChartType.bar, [
      { name: 'Joiners', labels: F.months.map(m => m.label), values: F.months.map(m => m.joins) },
      { name: 'Exits', labels: F.months.map(m => m.label), values: F.months.map(m => m.exits) },
    ], { x: 0.5, y: 1.3, w: 12.3, h: 5.5, barGrouping: 'clustered', chartColors: [TEAL, 'C98A1B'], showLegend: true, legendPos: 'b', showValue: true, valGridLine: { style: 'none' } });
    foot(s);

    if (F.c.dept) {
      s = pptx.addSlide(); title(s, 'Attrition by department (12 months)');
      const head = ['Department', 'Active now', 'Exits', 'Attrition'].map(t => ({ text: t, options: { bold: true, color: 'FFFFFF', fill: { color: TEAL } } }));
      s.addTable([head].concat(F.byDept.map(d => [d.dept, String(d.active), String(d.exits), pct(d.rate)])), { x: 0.5, y: 1.4, w: 12.3, fontSize: 14, fontFace: 'Calibri', border: { type: 'solid', color: 'D2DFDF', pt: 1 }, colW: [5.3, 2.4, 2.2, 2.4] });
      foot(s);
    }

    if (F.byLoc.length || F.byGender.length) {
      s = pptx.addSlide(); title(s, 'Where our people are');
      if (F.byLoc.length) s.addChart(pptx.ChartType.doughnut, [{ name: 'Location', labels: F.byLoc.map(x => x[0]), values: F.byLoc.map(x => x[1]) }], { x: 0.5, y: 1.4, w: 6, h: 5.2, showPercent: true, showLegend: true, legendPos: 'b', showTitle: true, title: 'By location', chartColors: [TEAL, '4FA3A1', '9CCFCB', 'C98A1B', 'E2C27D', '5A7476'] });
      if (F.byGender.length) s.addChart(pptx.ChartType.doughnut, [{ name: 'Gender', labels: F.byGender.map(x => x[0]), values: F.byGender.map(x => x[1]) }], { x: 6.8, y: 1.4, w: 6, h: 5.2, showPercent: true, showLegend: true, legendPos: 'b', showTitle: true, title: 'By gender', chartColors: [TEAL, 'C98A1B', '9CCFCB', '5A7476'] });
      foot(s);
    }

    s = pptx.addSlide(); title(s, 'Key observations');
    s.addText(obs.map(t => ({ text: t, options: { bullet: true } })), { x: 0.5, y: 1.4, w: 12.3, h: 5.3, fontSize: 18, color: INK, fontFace: 'Calibri', paraSpaceAfter: 12 });
    foot(s);

    const deck = await pptx.write({ outputType: 'blob' });
    return {
      title: 'HR dashboard deck ready',
      html: '<p>Built a <b>' + pptx.slides.length + '-slide deck</b> from <b>' + esc(ctx.sheet.name) + '</b>. Every figure is calculated from all ' + F.total + ' rows, as of ' + esc(fmtDate(asOf)) + '.</p>' +
        table(['Active headcount', 'Joiners (12 m)', 'Exits (12 m)', 'Attrition (12 m)'], [[String(F.active), String(F.joins12), String(F.exits12), pct(F.attrition)]]) +
        (F.c.dept ? table(['Department', 'Active', 'Exits (12 m)', 'Attrition'], F.byDept.map(d => [d.dept, String(d.active), String(d.exits), pct(d.rate)])) : '') +
        '<p><b>Key observations</b></p><ul>' + obs.map(o => '<li>' + esc(o) + '</li>').join('') + '</ul>',
      files: [{ name: 'HR Dashboard ' + isoDate(asOf) + '.pptx', blob: deck, label: 'Download deck (.pptx)' }],
      historyText: obs.join(' '),
    };
  }

  // ── 3. Interview Invites ───────────────────────────────────────────────────
  function toTime(v) {
    if (typeof v === 'number' && v >= 0 && v < 1) { const m = Math.round(v * 1440); return [Math.floor(m / 60), m % 60]; }
    const s = String(v == null ? '' : v).trim().toLowerCase();
    let m = s.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/);
    if (!m) m = s.match(/(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)/);
    if (!m) return null;
    let hh = +m[1]; const mm = +(m[2] || 0);
    if (m[3] === 'pm' && hh < 12) hh += 12;
    if (m[3] === 'am' && hh === 12) hh = 0;
    return hh < 24 && mm < 60 ? [hh, mm] : null;
  }
  const icsEsc = s => String(s || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const icsTime = d => d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + 'T' + String(d.getHours()).padStart(2, '0') + String(d.getMinutes()).padStart(2, '0') + '00';
  function vevent(e) {
    return ['BEGIN:VEVENT', 'UID:' + e.uid, 'DTSTAMP:' + icsTime(new Date()), 'DTSTART:' + icsTime(e.start), 'DTEND:' + icsTime(e.end),
      'SUMMARY:' + icsEsc(e.summary), 'LOCATION:' + icsEsc(e.location), 'DESCRIPTION:' + icsEsc(e.description),
      ...e.attendees.filter(a => a.email).map(a => 'ATTENDEE;CN=' + icsEsc(a.name) + ';ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:' + a.email),
      'END:VEVENT'].join('\r\n');
  }
  // PUBLISH: calendar files to open or forward (adds the event); REQUEST would
  // need an organiser mailbox, which a local app does not have.
  const calendar = events => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Logmark//Interview Invites//EN', 'METHOD:PUBLISH', 'CALSCALE:GREGORIAN', ...events.map(vevent), 'END:VCALENDAR'].join('\r\n') + '\r\n';

  async function interviewInvites(ctx) {
    if (!ctx.sheet) return needSheet('the interview schedule', ['Candidate Name', 'Email', 'Position', 'Interview Date', 'Start Time', 'Duration (mins)', 'Interviewer', 'Interviewer Email', 'Mode']);
    const h = ctx.sheet.headers;
    const c = {
      name: col(h, ['candidate name', 'candidate', 'name']), email: col(h, ['candidate email', 'email', 'email id']),
      position: col(h, ['position', 'role', 'designation', 'job title']), date: col(h, ['interview date', 'date']),
      time: col(h, ['start time', 'time', 'slot']), dur: col(h, ['duration mins', 'duration', 'minutes']),
      iv: col(h, ['interviewer', 'panel', 'interviewer name']), ivEmail: col(h, ['interviewer email', 'panel email']),
      mode: col(h, ['mode', 'location', 'venue', 'meeting link', 'link']),
    };
    const rows = pickRows(ctx.sheet.fullDataset, ctx.text).filter(r => c.name && !blank(r[c.name]));
    const events = [], entries = [], out = [], issues = [];
    rows.forEach((r, i) => {
      const name = String(r[c.name]).trim();
      const d = c.date ? toDate(r[c.date]) : null;
      const t = c.time ? toTime(r[c.time]) : null;
      const dur = (c.dur && num(r[c.dur])) || 45;
      const problems = [];
      if (!d) problems.push('no valid date');
      if (!t) problems.push('no valid time');
      const email = c.email ? String(r[c.email] || '').trim() : '';
      if (!email) problems.push('no candidate email');
      if (problems.length) { out.push([name, '', '', warn('Skipped: ' + problems.join(', '))]); return; }
      const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), t[0], t[1]);
      const end = new Date(start.getTime() + dur * 60000);
      const position = c.position ? String(r[c.position] || '').trim() : '';
      const iv = c.iv ? String(r[c.iv] || '').trim() : '';
      const mode = c.mode ? String(r[c.mode] || '').trim() : '';
      const e = {
        uid: 'slmforge-' + isoDate(start) + '-' + i + '-' + Math.random().toString(36).slice(2, 8) + '@slmforge.local', start, end,
        summary: 'Interview: ' + name + (position ? ' - ' + position : ''), location: mode,
        description: 'Interview for ' + (position || 'the role') + (iv ? ' with ' + iv : '') + '. Duration: ' + dur + ' minutes.',
        attendees: [{ name, email }, ...(iv ? [{ name: iv, email: c.ivEmail ? String(r[c.ivEmail] || '').trim() : '' }] : [])],
        iv, name, mode,
      };
      events.push(e);
      out.push([name, start.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }) + ', ' + start.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }) + ' (' + dur + ' min)', iv, ok('Invite ready')]);
    });
    // The same interviewer booked twice at overlapping times.
    for (let a = 0; a < events.length; a++) for (let b = a + 1; b < events.length; b++) {
      const x = events[a], y = events[b];
      if (x.iv && x.iv === y.iv && x.start < y.end && y.start < x.end) issues.push(x.iv + ' is booked for ' + x.name + ' and ' + y.name + ' at overlapping times.');
    }
    if (!events.length) return { title: 'No invites created', html: '<p>None of the rows had a valid date, time and candidate email.</p>' + table(['Candidate', 'When', 'Interviewer', 'Status'], out), files: [], historyText: 'No interview invites created.' };
    for (const e of events) {
      const ics = new Blob([calendar([e])], { type: 'text/calendar' });
      entries.push(['Invites/' + safeFile(e.name) + '.ics', ics]);
      entries.push(['Email drafts/' + safeFile(e.name) + '.eml', await emlDraft({
        to: e.name + ' <' + e.attendees[0].email + '>', cc: e.attendees[1] && e.attendees[1].email ? e.attendees[1].name + ' <' + e.attendees[1].email + '>' : '',
        subject: e.summary,
        body: 'Dear ' + firstName(e.name) + ',\n\nThank you for your interest. Your interview is scheduled for ' + e.start.toLocaleString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }) +
          (e.mode ? ' (' + e.mode + ')' : '') + (e.iv ? ' with ' + e.iv : '') + '. The calendar invite is attached.\n\nRegards,\n' + (profile().name || 'HR Team'),
        attachments: [{ name: 'invite.ics', type: 'text/calendar', blob: ics }],
      })]);
    }
    entries.push(['All interviews.ics', new Blob([calendar(events)], { type: 'text/calendar' })]);
    return {
      title: 'Interview invites: ' + events.length + ' ready',
      html: '<p>Created <b>' + events.length + ' calendar invite' + (events.length === 1 ? '' : 's') + '</b> from <b>' + esc(ctx.sheet.name) + '</b>, each with an email draft to the candidate (interviewer in Cc). Nothing has been sent.</p>' +
        table(['Candidate', 'When', 'Interviewer', 'Status'], out) +
        (issues.length ? '<p style="color:var(--amber,#b45309)"><b>Check before sending:</b></p><ul>' + issues.map(i => '<li>' + esc(i) + '</li>').join('') + '</ul>' : '<p style="font-size:12px;color:var(--text3)">No interviewer is double-booked.</p>') +
        '<p style="font-size:12px;color:var(--text3)">Open "All interviews.ics" to add every slot to your calendar at once.</p>',
      files: [{ name: 'Interview invites ' + isoDate(today()) + '.zip', blob: await zip(entries), label: 'Download invites + email drafts (.zip)' }],
      historyText: 'Created ' + events.length + ' interview invites.' + (issues.length ? ' Clashes: ' + issues.join(' ') : ''),
    };
  }

  // ── 4. HR Data Quality Checker ─────────────────────────────────────────────
  function dataQuality(ctx) {
    if (!ctx.sheet) return needSheet('the HR spreadsheet to check', ['any columns, for example Employee ID, Name, Email, Phone, Department, Date of Joining, Exit Date, CTC']);
    const h = ctx.sheet.headers.filter(x => x !== 'Sheet');
    const rows = ctx.sheet.fullDataset;
    const issues = [];
    const label = (r, i) => { const idc = col(h, ['employee id', 'emp id', 'id', 'employee code']); const nc = col(h, ['name', 'employee name', 'candidate name']); return [idc ? r[idc] : '', nc ? r[nc] : ''].filter(Boolean).join(' · ') || 'Row ' + (i + 2); };
    const add = (i, column, value, problem, fix) => issues.push({ row: i + 2, who: label(rows[i], i), column, value: value == null ? '' : String(value), problem, fix });
    const idCol = col(h, ['employee id', 'emp id', 'employee code', 'emp code', 'id']);
    const keyCols = [idCol, col(h, ['name', 'employee name', 'candidate name']), col(h, ['email', 'email id']), col(h, ['department', 'dept'])].filter(Boolean);
    const emailCols = h.filter(x => /e-?mail/i.test(x));
    const phoneCols = h.filter(x => /phone|mobile|contact no|contact number/i.test(x));
    const dateCols = h.filter(x => /date|doj|dob|lwd|joining|last working/i.test(x));
    const joinCol = col(h, ['date of joining', 'joining date', 'doj', 'start date']);
    const exitCol = col(h, ['exit date', 'last working day', 'lwd', 'relieving date']);
    const numCols = h.filter(x => !dateCols.includes(x) && !phoneCols.includes(x) && x !== idCol && (/ctc|salary|amount|balance|leave|days|count|age|experience|score|pay|bonus/i.test(x) ||
      rows.filter(r => !blank(r[x])).length && rows.filter(r => num(r[x]) != null).length / rows.filter(r => !blank(r[x])).length >= 0.8));

    // Exact duplicate rows (reported once per extra copy).
    const seen = new Map();
    rows.forEach((r, i) => { const k = JSON.stringify(h.map(x => r[x])); if (seen.has(k)) add(i, '(whole row)', '', 'Exact duplicate of row ' + (seen.get(k) + 2), 'Delete the duplicate row'); else seen.set(k, i); });
    const dupRows = new Set(issues.map(x => x.row));
    // Duplicate IDs (excluding exact duplicate rows already reported).
    if (idCol) {
      const ids = new Map();
      rows.forEach((r, i) => { if (blank(r[idCol]) || dupRows.has(i + 2)) return; const k = String(r[idCol]).trim().toLowerCase(); if (ids.has(k)) add(i, idCol, r[idCol], 'Same ' + idCol + ' as row ' + (ids.get(k) + 2), 'Give each employee a unique ID'); else ids.set(k, i); });
    }
    rows.forEach((r, i) => {
      if (dupRows.has(i + 2)) return;
      keyCols.forEach(k => { if (blank(r[k])) add(i, k, '', 'Missing ' + k, 'Fill in ' + k); });
      emailCols.forEach(k => { if (!blank(r[k]) && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(String(r[k]).trim())) add(i, k, r[k], 'Not a valid email address', 'Correct the email address'); });
      phoneCols.forEach(k => {
        if (blank(r[k])) return;
        const digits = String(r[k]).replace(/[\s()+-]/g, '');
        if (!/^\d+$/.test(digits) || (digits.length !== 10 && !(digits.length === 12 && digits.startsWith('91')))) add(i, k, r[k], 'Not a valid 10-digit phone number', 'Correct the phone number');
      });
      dateCols.forEach(k => {
        if (blank(r[k])) return;
        const d = toDate(r[k]);
        if (!d) add(i, k, r[k], 'Not a recognisable date', 'Enter the date as DD/MM/YYYY');
        else if (k === joinCol && d.getTime() > today().getTime() + 180 * DAY) add(i, k, r[k], 'Joining date is more than 6 months in the future', 'Check the year');
      });
      if (joinCol && exitCol && !blank(r[joinCol]) && !blank(r[exitCol])) {
        const j = toDate(r[joinCol]), e = toDate(r[exitCol]);
        if (j && e && e < j) add(i, exitCol, r[exitCol], exitCol + ' is before ' + joinCol, 'Check both dates');
      }
      numCols.forEach(k => {
        if (blank(r[k])) return;
        const n = num(r[k]);
        if (n == null) add(i, k, r[k], 'Text in a number column', 'Enter a number or leave it blank');
        else if (n < 0) add(i, k, r[k], 'Negative value', 'Check the value');
      });
    });
    // Outliers: far outside the middle half of the values (3 x IQR).
    numCols.forEach(k => {
      const vals = rows.map((r, i) => [num(r[k]), i]).filter(([n, i]) => n != null && n >= 0 && !dupRows.has(i + 2));
      if (vals.length < 10) return;
      const s = vals.map(v => v[0]).sort((a, b) => a - b);
      const q = p => s[Math.floor((s.length - 1) * p)];
      const iqr = q(0.75) - q(0.25);
      if (!iqr) return;
      vals.forEach(([n, i]) => { if (n > q(0.75) + 3 * iqr || n < q(0.25) - 3 * iqr) add(i, k, rows[i][k], 'Unusual value (far outside the normal range for ' + k + ')', 'Check for a typo'); });
    });
    issues.sort((a, b) => a.row - b.row);

    const byType = {};
    issues.forEach(x => { const t = x.problem.replace(/ (as|of) row \d+$/, '').replace(/^Missing .*/, 'Missing required value').replace(/^Same .*/, 'Duplicate ID').replace(/^Exact duplicate.*/, 'Exact duplicate row').replace(/^Unusual value.*/, 'Unusual value').replace(/ is before .*/, ' is before joining date'); byType[t] = (byType[t] || 0) + 1; });
    const rowsAffected = new Set(issues.map(x => x.row)).size;
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet([['Issue', 'Count'], ...Object.entries(byType), [], ['Rows checked', rows.length], ['Rows with issues', rowsAffected]]), 'Summary');
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.aoa_to_sheet([['Row', 'Employee', 'Column', 'Value', 'Issue', 'Suggested fix'], ...issues.map(x => [x.row, x.who, x.column, x.value, x.problem, x.fix])]), 'Issues');
    const report = new Blob([window.XLSX.write(wb, { bookType: 'xlsx', type: 'array' })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    return {
      title: issues.length ? issues.length + ' data issues found' : 'No issues found',
      html: '<p>Checked <b>' + rows.length + ' rows</b> of <b>' + esc(ctx.sheet.name) + '</b>: ' + (issues.length ? '<b>' + issues.length + ' issue' + (issues.length === 1 ? '' : 's') + '</b> in ' + rowsAffected + ' row' + (rowsAffected === 1 ? '' : 's') + '.' : 'no issues found.') + '</p>' +
        (issues.length ? table(['Issue', 'Count'], Object.entries(byType).map(([k, v]) => [k, String(v)])) +
          table(['Row', 'Employee', 'Column', 'Value', 'Issue'], issues.slice(0, 15).map(x => [String(x.row), x.who, x.column, x.value, x.problem])) +
          (issues.length > 15 ? '<p style="font-size:12px;color:var(--text3)">Showing the first 15. The report has all ' + issues.length + '.</p>' : '') : '') +
        '<p style="font-size:12px;color:var(--text3)">Checks: duplicates, missing names/IDs/emails/departments, email and phone format, dates, exit before joining, text or negative numbers, unusual values.</p>',
      files: issues.length ? [{ name: 'Data quality report ' + isoDate(today()) + '.xlsx', blob: report, label: 'Download issue report (.xlsx)' }] : [],
      historyText: 'Data check of ' + ctx.sheet.name + ': ' + issues.length + ' issues. ' + Object.entries(byType).map(([k, v]) => k + ': ' + v).join('; ') + '.',
      issues,
    };
  }

  // ── 5. Exit Pack ───────────────────────────────────────────────────────────
  const EXIT_CHECKLIST = [
    ['Resignation accepted and last working day confirmed in writing', 'HR'],
    ['Knowledge transfer plan agreed and completed', 'Manager'],
    ['Laptop, ID card, access cards and other company assets returned', 'IT / Admin'],
    ['System, email and application access removed on the last working day', 'IT'],
    ['Pending expense claims and advances cleared', 'Finance'],
    ['Leave balance confirmed for settlement', 'HR'],
    ['No-dues clearance signed by all departments', 'HR'],
    ['Exit interview completed', 'HR'],
    ['Full and final settlement processed', 'Payroll'],
    ['Relieving and experience letters issued', 'HR'],
  ];

  async function exitPack(ctx) {
    if (!ctx.sheet) return needSheet('the exits spreadsheet', ['Employee ID', 'Name', 'Email', 'Designation', 'Department', 'Date of Joining', 'Last Working Day']);
    const c = letterColumns(ctx.sheet.headers);
    const rows = pickRows(ctx.sheet.fullDataset, ctx.text).filter(r => c.name && !blank(r[c.name]));
    if (!rows.length) return { title: 'No rows to process', html: '<p>I could not find a Name column with values in ' + esc(ctx.sheet.name) + '.</p>', files: [], historyText: 'No exit pack created.' };
    const entries = [], out = [];
    for (const r of rows) {
      const rel = buildLetter('relieving', r, c), exp = buildLetter('experience', r, c);
      const name = rel.name, dir = safeFile(name) + '/';
      const relDoc = await letterDoc({ to: rel.to, subject: rel.subject, paras: rel.paras, closing: rel.closing });
      const expDoc = await letterDoc({ to: exp.to, subject: exp.subject, paras: exp.paras, closing: exp.closing });
      const lwd = c.lwd ? toDate(r[c.lwd]) : null;
      const chk = await checklistDoc('Exit checklist: ' + name, (c.id && r[c.id] ? r[c.id] + ' · ' : '') + (c.designation ? (r[c.designation] || '') + ' · ' : '') + 'Last working day ' + (lwd ? fmtDate(lwd) : '[to confirm]'), EXIT_CHECKLIST);
      entries.push([dir + 'Relieving letter - ' + safeFile(name) + '.docx', relDoc], [dir + 'Experience letter - ' + safeFile(name) + '.docx', expDoc], [dir + 'Exit checklist - ' + safeFile(name) + '.docx', chk]);
      const email = c.email ? String(r[c.email] || '').trim() : '';
      if (email) entries.push([dir + 'Email draft - ' + safeFile(name) + '.eml', await emlDraft({
        to: name + ' <' + email + '>', subject: 'Your relieving and experience letters',
        body: 'Dear ' + firstName(name) + ',\n\nPlease find attached your relieving letter and experience letter.\n\nThank you for your contributions, and all the best for the future.\n\nRegards,\n' + (profile().name || 'HR Team'),
        attachments: [{ name: 'Relieving letter.docx', type: DOCX, blob: relDoc }, { name: 'Experience letter.docx', type: DOCX, blob: expDoc }],
      })]);
      const missing = [...new Set(rel.missing.concat(exp.missing))];
      const days = lwd ? Math.round((lwd - today()) / DAY) : null;
      out.push([name, lwd ? fmtDate(lwd) + (days != null ? ' (' + (days >= 0 ? 'in ' + days + ' days' : Math.abs(days) + ' days ago') + ')' : '') : warn('No last working day'), email ? ok('Draft ready') : warn('No email'), missing.length ? warn('Missing: ' + missing.join(', ')) : ok('Complete')]);
    }
    return {
      title: 'Exit pack: ' + rows.length + ' employee' + (rows.length === 1 ? '' : 's'),
      html: '<p>Prepared exit packs for <b>' + rows.length + ' employee' + (rows.length === 1 ? '' : 's') + '</b> from <b>' + esc(ctx.sheet.name) + '</b>: relieving letter, experience letter, a 10-point exit checklist and an email draft with both letters. Nothing has been sent.</p>' +
        table(['Employee', 'Last working day', 'Email draft', 'Letters'], out) +
        '<p style="font-size:12px;color:var(--text3)">Send the letters after the last working day, once no-dues clearance is complete.</p>',
      files: [{ name: 'Exit packs ' + isoDate(today()) + '.zip', blob: await zip(entries), label: 'Download exit packs (.zip)' }],
      historyText: 'Prepared exit packs for: ' + rows.map(r => r[c.name]).join(', ') + '.',
    };
  }

  // ── Chat rendering ─────────────────────────────────────────────────────────
  const PIPELINES = { letterBatch, dashboardDeck, interviewInvites, dataQuality, exitPack };

  async function run(pipeline, ctx) {
    const fn = PIPELINES[pipeline];
    if (!fn) throw new Error('Unknown agent: ' + pipeline);
    return fn(ctx);
  }

  // Result card with download buttons; downloads stay on this computer.
  function render(el, result) {
    el.innerHTML = '<div style="display:flex;flex-direction:column;gap:6px">' +
      '<div style="font-weight:700;font-size:14px">' + esc(result.title) + '</div>' + result.html +
      (result.files.length ? '<div class="agent-files" style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px">' +
        result.files.map((f, i) => '<button type="button" data-i="' + i + '" style="padding:8px 14px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:#fff;font-weight:600;font-size:12px;cursor:pointer">⬇ ' + esc(f.label) + '</button>').join('') + '</div>' : '') +
      '<div style="font-size:11px;color:var(--text3);margin-top:4px">⚙ Made by code on this computer from your spreadsheet. No AI model was used for these figures.</div></div>';
    el.querySelectorAll('.agent-files button').forEach(b => b.addEventListener('click', () => {
      const f = result.files[+b.dataset.i];
      const a = document.createElement('a');
      a.href = URL.createObjectURL(f.blob);
      a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }));
  }

  window.HRAgents = { run, render, PIPELINES, _test: { toDate, toTime, num, col, pickRows, dashboardFigures, buildLetter, letterColumns, calendar } };
})();
