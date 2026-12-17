/*
 * Logmark personas
 * ------------------
 * A persona is a layer on top of an assistant, not a copy of it. The
 * assistant keeps its role, knowledge base and strict-mode rules; a persona
 * only changes voice: tone, audience, style and optionally temperature and
 * answer length. Shared by Studio (editor, test, compare) and the chat.
 *
 * Stored on the assistant profile:
 *   personas:           [{ id, name, icon, tone, audience, instructions, temp, maxTok }]
 *   defaultPersonaId:   id or '' (no persona)
 *   allowPersonaSwitch: true to show the persona switcher in the published chat
 */
(function () {
  'use strict';

  var TONES = ['Neutral', 'Friendly', 'Formal', 'Concise', 'Empathetic', 'Enthusiastic', 'Direct', 'Simple / plain language'];

  var STARTERS = [
    { name: 'Friendly guide', icon: '\ud83d\ude0a', tone: 'Friendly', audience: 'General users', instructions: 'Warm and encouraging. Use short sentences and everyday words. Offer a helpful next step at the end.' },
    { name: 'Formal expert', icon: '\ud83c\udf93', tone: 'Formal', audience: 'Professionals and managers', instructions: 'Precise and professional. Use correct terminology, structured paragraphs and no slang.' },
    { name: 'Quick answer', icon: '\u26a1', tone: 'Concise', audience: 'Busy users', instructions: 'Answer in at most three sentences or five bullet points. Lead with the answer. No preamble.', maxTok: 256 },
  ];

  function newId() {
    return 'per_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function list(profile) {
    return (profile && Array.isArray(profile.personas)) ? profile.personas : [];
  }

  function find(profile, id) {
    if (!id) return null;
    return list(profile).find(function (p) { return p.id === id; }) || null;
  }

  // Add the persona block AFTER the assistant's own prompt, so the role,
  // knowledge-base and safety rules above it always win.
  function compose(basePrompt, persona) {
    var base = basePrompt || 'You are a helpful AI assistant.';
    if (!persona) return base;
    var lines = ['', '---', 'PERSONA: ' + (persona.name || 'Custom persona')];
    if (persona.tone) lines.push('Tone: ' + persona.tone + '.');
    if (persona.audience) lines.push('Audience: ' + persona.audience + '. Adjust vocabulary and depth for them.');
    if (persona.instructions) lines.push('Style: ' + persona.instructions);
    lines.push('The persona changes only your voice, tone and style. Facts, scope, knowledge-base grounding and every rule above still apply exactly as written.');
    return base + '\n' + lines.join('\n');
  }

  function genParams(params, persona) {
    var temp = params && params.temp != null ? params.temp : 0.1;
    var maxTok = params && params.maxTok ? params.maxTok : 1024;
    if (persona) {
      if (persona.temp !== '' && persona.temp != null && !isNaN(persona.temp)) temp = Number(persona.temp);
      if (persona.maxTok) maxTok = Number(persona.maxTok);
    }
    return { temp: temp, maxTok: maxTok };
  }

  function sanitize(p) {
    var t = p.temp === '' || p.temp == null ? null : Math.max(0, Math.min(2, Number(p.temp)));
    var m = p.maxTok === '' || p.maxTok == null ? null : Math.max(32, Math.min(8192, parseInt(p.maxTok, 10) || 0)) || null;
    return {
      id: p.id || newId(),
      name: String(p.name || '').trim().slice(0, 60) || 'Untitled persona',
      icon: Array.from(String(p.icon || '').trim()).slice(0, 8).join('') || '\ud83c\udfad',
      tone: String(p.tone || '').trim().slice(0, 60),
      audience: String(p.audience || '').trim().slice(0, 120),
      instructions: String(p.instructions || '').trim().slice(0, 1500),
      temp: isNaN(t) ? null : t,
      maxTok: m,
    };
  }

  window.SLMPersonas = {
    TONES: TONES,
    STARTERS: STARTERS,
    newId: newId,
    list: list,
    find: find,
    compose: compose,
    genParams: genParams,
    sanitize: sanitize,
  };
})();
