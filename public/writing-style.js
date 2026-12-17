// "Write like me": learns how a user writes from a few of their own emails,
// memos or letters, entirely on this machine, and turns that into prompt
// guidance (greeting, sign-off, sentence length, layout, tone, spelling).
// Only the derived profile and one short masked excerpt are stored.
(function () {
  const KEY = 'slmforge_writing_style';
  const CHAT_KEY = 'slmforge_style_chats';

  const GREETING = /^(hi|hello|hey|dear|good (?:morning|afternoon|evening)|greetings)\b\s*([^\n]{0,40})$/i;
  const GROUP = /^(all|team|everyone|folks|both|colleagues|sir|madam|sir\/madam)\b/i;
  const SIGNOFF = /^(regards|best|best regards|kind regards|warm regards|warmly|thanks|thank you|many thanks|thanks and regards|thanks & regards|cheers|sincerely|yours sincerely|yours faithfully|yours truly|with regards|with best regards|rgds)[\s,.!]*$/i;
  const BULLET = /^\s*(?:[-*•●]|\d+[.)])\s+\S/;
  // [British, American] word patterns (each matches whole words only).
  const SPELLING = [
    ['organis\\w*', 'organiz\\w*'], ['colour\\w*', 'color\\w*'], ['behaviour\\w*', 'behavior\\w*'],
    ['centre\\w*', 'center\\w*'], ['programme\\w*', 'program(?!me)\\w*'], ['analys(?:e|ed|es|ing)', 'analyz\\w*'],
    ['favour\\w*', 'favor\\w*'], ['labour\\w*', 'labor\\w*'], ['prioritis\\w*', 'prioritiz\\w*'],
    ['recognis\\w*', 'recogniz\\w*'], ['realis\\w*', 'realiz\\w*'], ['utilis\\w*', 'utiliz\\w*'],
  ];
  const STOP = new Set('a an the and or but of to in on at for with by from is are was were be been it this that these those i we you they he she as so if then than our your my their its us me them do does did have has had will would can could should may might not no yes also just very please'.split(' '));

  const lines = t => t.split(/\r?\n/).map(l => l.trim());
  const words = t => (t.match(/[A-Za-z][A-Za-z'’-]*/g) || []);
  const mode = arr => {
    const c = {};
    arr.forEach(x => { c[x] = (c[x] || 0) + 1; });
    return Object.entries(c).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  };
  const mask = t => t
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/\+?\d[\d\s-]{6,}\d/g, '[number]');

  // Splits one sample into greeting, body paragraphs, sign-off and signature name.
  function parts(text) {
    const ls = lines(text);
    const nonEmpty = ls.map((l, i) => [l, i]).filter(([l]) => l);
    let greeting = null, signoff = null, name = null, start = 0, end = ls.length;
    if (nonEmpty.length) {
      const [first, fi] = nonEmpty[0];
      const m = first.match(GREETING);
      if (m) {
        const rest = m[2].replace(/[,!.:]+$/, '').trim();
        const punct = (first.match(/[,!:]$/) || [''])[0];
        const who = !rest ? '' : GROUP.test(rest) ? ' ' + rest : ' [name]';
        greeting = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase() + who + punct;
        start = fi + 1;
      }
      const tail = nonEmpty.slice(-6);
      for (let k = 0; k < tail.length; k++) {
        const [l, li] = tail[k];
        if (SIGNOFF.test(l)) {
          signoff = l.replace(/\s+$/, '');
          const next = tail[k + 1];
          if (next && next[0].split(/\s+/).length <= 4 && !/[@\d]/.test(next[0])) name = next[0];
          end = li;
          break;
        }
      }
    }
    const body = ls.slice(start, end).join('\n').trim();
    const paragraphs = body.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
    return { greeting, signoff, name, body, paragraphs };
  }

  function analyse(samples) {
    const texts = samples.map(s => (s.text || '').trim()).filter(t => words(t).length >= 15);
    if (!texts.length) throw new Error('Add at least one sample of 15 words or more');
    const ps = texts.map(parts);
    const allBody = ps.map(p => p.body).join('\n\n');
    const sentences = allBody.replace(/\n+/g, ' ').split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(s => words(s).length >= 2);
    const wc = words(allBody).length;
    const avgSentence = sentences.length ? Math.round(sentences.reduce((a, s) => a + words(s).length, 0) / sentences.length) : 0;
    const paras = ps.flatMap(p => p.paragraphs);
    const avgParagraph = paras.length ? +(sentences.length / paras.length).toFixed(1) : 0;
    const bulletSamples = ps.filter(p => p.body.split('\n').filter(l => BULLET.test(l)).length >= 2).length;
    const contractions = (allBody.match(/\b\w+(?:n['’]t|['’](?:re|ll|ve|m|d))\b/gi) || []).length;
    const contractionRate = wc ? contractions / wc * 100 : 0;
    const exclaims = (allBody.match(/!/g) || []).length;
    const we = (allBody.match(/\b(we|our|us)\b/gi) || []).length;
    const iMe = (allBody.match(/\b(I|my|me)\b/g) || []).length;
    let uk = 0, us = 0;
    for (const [b, a] of SPELLING) {
      uk += (allBody.match(new RegExp('\\b' + b + '\\b', 'gi')) || []).length;
      us += (allBody.match(new RegExp('\\b' + a + '\\b', 'gi')) || []).length;
    }
    // Phrases (3-4 words) the user repeats across different samples.
    const seen = new Map();
    ps.forEach((p, si) => {
      const ws = words(p.body.toLowerCase());
      const here = new Set();
      for (let n = 3; n <= 4; n++) {
        for (let i = 0; i + n <= ws.length; i++) {
          const g = ws.slice(i, i + n);
          if (g.filter(w => !STOP.has(w)).length < 1 || STOP.has(g[0]) && STOP.has(g[n - 1])) continue;
          here.add(g.join(' '));
        }
      }
      here.forEach(g => seen.set(g, (seen.get(g) || 0) + 1));
    });
    let phrases = [...seen.entries()].filter(([, k]) => k >= 2).sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).map(([g]) => g);
    // Drop phrases that mostly repeat a stronger one ("find attached the" vs "please find attached").
    const overlaps = (a, b) => {
      const x = a.split(' '), y = new Set(b.split(' '));
      return x.filter(w => y.has(w)).length >= Math.min(x.length, y.size) - 1;
    };
    const picked = [];
    for (const g of phrases) {
      if (!picked.some(h => overlaps(g, h))) picked.push(g);
      if (picked.length === 4) break;
    }
    phrases = picked;

    // One short example of their writing (first body paragraphs of the longest sample).
    const longest = ps.slice().sort((a, b) => words(b.body).length - words(a.body).length)[0];
    let excerpt = '';
    for (const para of longest.paragraphs) {
      const next = excerpt ? excerpt + '\n\n' + para : para;
      if (words(next).length > 90) {
        if (!excerpt) excerpt = para.split(/(?<=[.!?])\s+/).reduce((acc, s) => words(acc + ' ' + s).length <= 90 ? (acc ? acc + ' ' + s : s) : acc, '');
        break;
      }
      excerpt = next;
    }

    return {
      samples: texts.length,
      words: wc,
      greeting: mode(ps.map(p => p.greeting).filter(Boolean)),
      signoff: mode(ps.map(p => p.signoff).filter(Boolean)),
      name: mode(ps.map(p => p.name).filter(Boolean)),
      avgSentence,
      avgParagraph,
      bullets: bulletSamples > 0 && bulletSamples * 2 >= ps.length,
      tone: contractionRate >= 1 || exclaims >= 2 ? 'friendly' : 'formal',
      contractions: contractionRate >= 1,
      exclamations: exclaims >= 2,
      voice: we > iMe * 1.5 ? 'we' : iMe > we * 1.5 ? 'I' : 'mixed',
      spelling: uk > us ? 'British' : us > uk ? 'American' : null,
      phrases,
      excerpt: mask(excerpt),
    };
  }

  const describeLength = n => n <= 12 ? 'short' : n <= 20 ? 'medium-length' : 'long';

  // Prompt block. Style only: grounding rules still govern facts.
  // `draft: false` (a question about documents, not a letter or email) leaves
  // out the greeting, sign-off, phrases and example, and asks for citations to
  // stay: with those in, 3B models wrapped cited answers in "Hi … Regards"
  // and dropped the citations.
  function toPrompt(p, opts) {
    p = p || load()?.profile;
    if (!p) return '';
    // Questions about documents get no style at all: even a light style block
    // made Llama-3.2-3B drop the [1] citations (0/3 vs 3/3 without it).
    const draft = !opts || opts.draft !== false;
    if (!draft) return '';
    const out = ['WRITING STYLE (write the way this user writes):'];
    if (p.greeting) out.push(`- In a letter, email or message, open with "${p.greeting}"${p.greeting.includes('[name]') ? ' (use the recipient\'s name)' : ''}.`);
    if (p.signoff) out.push(`- In a letter, email or message, close with "${p.signoff}"${p.name ? ` and then "${p.name}" on the next line` : ''}.`);
    out.push(`- Sentences: ${describeLength(p.avgSentence)}, about ${p.avgSentence} words on average.`);
    out.push(`- Layout: ${p.avgParagraph <= 2.5 ? 'short paragraphs' : 'fuller paragraphs'}${p.bullets ? '; bullet points for lists' : '; flowing prose rather than bullets'}.`);
    // "warm but brief", not "friendly": "friendly" made 3B models add filler
    // ("aims to improve work-life balance") the user never asked for.
    out.push(`- Tone: ${p.tone === 'friendly' ? 'warm but brief' : 'formal and polite'}${p.contractions ? ', with contractions (we\'re, don\'t)' : ', without contractions'}${p.voice === 'we' ? ', speaking as "we"' : p.voice === 'I' ? ', speaking as "I"' : ''}.`);
    if (p.spelling) out.push(`- Spelling: ${p.spelling} (${p.spelling === 'British' ? 'organise, colour, programme' : 'organize, color, program'}).`);
    if (p.phrases.length) out.push(`- Phrases they often use: ${p.phrases.map(x => '"' + x + '"').join(', ')}.`);
    // The stored excerpt is not sent: in testing, 3B models copied its content
    // ("submit through our leave tracker") and padded drafts to match it.
    out.push('Apply this style to wording, tone and layout only. Say only what the user asked to communicate; add no reasons, benefits or details of your own. Facts, names, numbers and citations must still follow the rules.');
    return out.join('\n');
  }

  const US_UK = [
    ['organiz', 'organis'], ['prioritiz', 'prioritis'], ['recogniz', 'recognis'], ['realiz', 'realis'],
    ['utiliz', 'utilis'], ['finaliz', 'finalis'], ['summariz', 'summaris'], ['apologiz', 'apologis'],
    ['analyze', 'analyse'], ['analyzed', 'analysed'], ['analyzing', 'analysing'],
    ['color', 'colour'], ['behavior', 'behaviour'], ['favor', 'favour'], ['honor', 'honour'], ['labor', 'labour'],
    ['center', 'centre'], ['program', 'programme'],
  ];
  const matchCase = (src, rep) => src === src.toUpperCase() ? rep.toUpperCase() : src[0] === src[0].toUpperCase() ? rep[0].toUpperCase() + rep.slice(1) : rep;

  // Applies the user's greeting, sign-off and spelling to a finished draft, in
  // code. The model writes the draft without style instructions: asking 3B
  // models to imitate a style made them invent content and ignore the rules.
  function applyToDraft(text, p) {
    p = p || load()?.profile;
    if (!p || !text) return text;
    let lines = text.replace(/\r\n/g, '\n').split('\n');
    // Greeting: first salutation line near the top (after an optional Subject line).
    const gi = lines.slice(0, 5).findIndex(l => /^\s*(dear|hi|hello|hey|good (?:morning|afternoon|evening)|greetings)\b[^\n]{0,60}$/i.test(l.trim()));
    if (gi >= 0 && p.greeting) {
      const who = lines[gi].trim().replace(/^(dear|hi|hello|hey|good (?:morning|afternoon|evening)|greetings)\b\s*/i, '').replace(/[,!:.]+$/, '').trim();
      // "Hi [name]," takes the draft's recipient ("Dear All," -> "Hi All,");
      // a fixed greeting such as "Hello team," is used as it is.
      lines[gi] = p.greeting.includes('[name]')
        ? (who ? p.greeting.replace('[name]', who) : p.greeting.replace(/\s*\[name\]/, ''))
        : p.greeting;
    }
    // Sign-off: last closing phrase; drop placeholder name/title lines after it.
    if (p.signoff) {
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) {
        if (SIGNOFF.test(lines[i].trim())) {
          const tail = lines.slice(i + 1);
          const keep = tail.filter(l => l.trim() && !/^\[.*\]$/.test(l.trim()) && !/^(hr|human resources)( department| team)?$/i.test(l.trim()) && l.trim() !== (p.name || ''));
          lines = lines.slice(0, i).concat([p.signoff], p.name ? [p.name] : [], keep.length && keep.length <= 2 && keep.every(l => l.split(/\s+/).length <= 6) ? [] : keep);
          break;
        }
      }
    }
    let out = lines.join('\n');
    if (p.spelling === 'British' || p.spelling === 'American') {
      for (const [us, uk] of US_UK) {
        const [from, to] = p.spelling === 'British' ? [us, uk] : [uk, us];
        const re = us.length < 6 || ['program', 'color', 'labor', 'honor', 'favor', 'center'].includes(us)
          ? new RegExp('\\b' + from + '(s|ed|ing)?\\b', 'gi')
          : new RegExp('\\b' + from + '(e|es|ed|ing|ation|ations)?\\b', 'gi');
        out = out.replace(re, (m, suf) => matchCase(m, to + (suf || '')));
      }
    }
    return out;
  }

  function load() {
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; }
  }
  function save(profile, sampleNames) {
    const rec = { profile, sampleNames: sampleNames || [], updatedAt: new Date().toISOString() };
    try { localStorage.setItem(KEY, JSON.stringify(rec)); } catch (e) {}
    return rec;
  }
  function clear() {
    try { localStorage.removeItem(KEY); } catch (e) {}
  }

  function chats() {
    try { return JSON.parse(localStorage.getItem(CHAT_KEY) || '{}'); } catch (e) { return {}; }
  }
  function isOn(chatId) { return !!load() && !!chats()[chatId || 'default']; }
  function setOn(chatId, on) {
    const c = chats();
    if (on) c[chatId || 'default'] = true; else delete c[chatId || 'default'];
    try { localStorage.setItem(CHAT_KEY, JSON.stringify(c)); } catch (e) {}
  }

  // Plain text of an uploaded sample: text files directly, everything else
  // (Word, PDF incl. scanned) through the local document engine.
  async function extractText(file) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (['txt', 'md'].includes(ext)) return await file.text();
    if (ext === 'eml') {
      const raw = await file.text();
      const i = raw.search(/\r?\n\r?\n/);
      return i >= 0 ? raw.slice(i).trim() : raw;
    }
    const [r] = await window.LogmarkEngine.extractFiles([file], 'recursive');
    if (!r || r.status !== 'success') throw new Error((r && r.error) || 'No text could be read from ' + file.name);
    return r.chunks.map(c => c.text.slice(c.overlap || 0)).join('\n\n');
  }

  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // The "Your style" card shown in the Profile panel.
  function renderCard(el) {
    if (!el) return;
    const rec = load();
    if (!rec) {
      el.innerHTML = '<div style="font-size:10px;color:var(--text3);padding:4px 0">No writing style learned yet.</div>';
      return;
    }
    const p = rec.profile;
    const row = (k, v) => v ? `<div style="display:flex;gap:8px;font-size:11px;line-height:1.5"><span style="min-width:92px;color:var(--text3)">${k}</span><span style="color:var(--text2);font-weight:600">${v}</span></div>` : '';
    el.innerHTML = `
      <div style="padding:10px 12px;background:var(--surface2);border:1px solid var(--border);border-radius:8px;display:flex;flex-direction:column;gap:3px">
        <div style="font-size:11px;font-weight:700;color:var(--accent);margin-bottom:4px">Your style · learned from ${p.samples} sample${p.samples === 1 ? '' : 's'} (${p.words} words)</div>
        ${row('Greeting', p.greeting && esc(p.greeting))}
        ${row('Sign-off', p.signoff && esc(p.signoff + (p.name ? ' / ' + p.name : '')))}
        ${row('Sentences', `${describeLength(p.avgSentence)} (~${p.avgSentence} words)`)}
        ${row('Layout', (p.avgParagraph <= 2.5 ? 'short paragraphs' : 'fuller paragraphs') + (p.bullets ? ', uses bullets' : ''))}
        ${row('Tone', (p.tone === 'friendly' ? 'friendly, direct' : 'formal, polite') + (p.voice !== 'mixed' ? `, speaks as "${p.voice}"` : ''))}
        ${row('Spelling', p.spelling)}
        ${row('Phrases', p.phrases.length && esc(p.phrases.map(x => '"' + x + '"').join(', ')))}
        <div style="font-size:10px;color:var(--text3);margin-top:4px">Used in your drafts: greeting, sign-off and spelling.</div>
      </div>`;
  }

  window.WritingStyle = { analyse, toPrompt, applyToDraft, load, save, clear, isOn, setOn, extractText, renderCard };
})();
