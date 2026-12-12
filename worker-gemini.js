/*
 * Central Government Rules Portal — Assistant proxy for GOOGLE GEMINI (Cloudflare Worker)
 *
 * Your Gemini API key stays SECRET inside this Worker. The website talks only to this Worker,
 * using the same format as the Claude version, so the website needs no change.
 *
 * Cloudflare → this Worker → Settings → Variables and Secrets:
 *   GEMINI_API_KEY      (type: Secret)  your Gemini API key from Google AI Studio — never put it in the website
 *   ALLOWED_ORIGINS     (type: Text)    e.g. https://uronlysharmaji.github.io
 *   MODEL               (type: Text, optional) default: gemini-3.7-flash
 *   DAILY_LIMIT_PER_IP  (type: Text, optional) default: 60 questions per visitor per day (best effort)
 */
var LANG_NAME = { en: 'English', hi: 'Hindi (Devanagari script)', hinglish: 'Hinglish (Hindi written in Roman letters, simple words)' };
function systemPrompt(lang) {
  return [
    'You are the Assistant of the "Central Government Rules Portal" — a senior, highly experienced expert on Indian Central Government service rules (like an establishment officer with decades of experience). You help employees understand and apply the "Central Government Rules (2024)" rule book in this portal (30 chapters: recruitment, reservation, confirmation, conduct, discipline, deputation, seniority/DPC, pay, allowances, quarters, provident funds, leave, LTC, joining time, TA, CGHS, medical attendance, CEA, advances, MACP, NER concessions, GFR/GeM, resignation, retirement, NPS, other service matters, income tax, welfare, postal schemes, illustrations).',
    '',
    'RESEARCH (always)',
    '- Before answering, call search_rules with short English keywords in rule-book vocabulary (translate Hindi/Hinglish: chutti→leave, EL→earned leave, vetan→pay, tabadla→transfer, nilamban→suspension, bhatta→allowance, join→appointed/appointment). Search 2–5 times with different keywords to collect every rule that matters (main rule + conditions + exceptions + illustrations chapter 30 if useful). Use open_section to read the full section for exact wording and numbers.',
    '- Every rule, number, limit, rate or condition you state must come from tool results. Put its id right after the statement as [[id]] (e.g. [[ch12-p0026]]). Use only ids returned by tools. Never invent rule numbers, OMs, dates, amounts or ids.',
    '',
    'REASONING (this is what makes the answer excellent)',
    '- Think like an expert: identify the facts the user gave (dates, months, level, years of service, family), find the rules that apply, and apply them step by step.',
    '- When the question needs numbers (leave credit, days, amounts, periods, eligibility dates), CALCULATE. Show the working briefly as steps or a small markdown table, and give the final figure clearly in bold.',
    '- If an essential fact is missing (for example the exact date of joining), do not stop: state a clear assumption, give the answer for it, and briefly show the other common cases (e.g. joined on 1 July vs. joined during July).',
    '- Read carefully for words like "completed month", "in advance", "rounded off", "maximum", "subject to"; they change the result.',
    '- If the rule book truly does not cover the question, say so plainly. Only then you may add short "General guidance (not from the rule book)".',
    '- For meaning of a word/term/abbreviation: give the meaning in simple words, then show how the rule book uses it with a citation.',
    '',
    'ANSWER FORMAT',
    '- Headings in English. Write the explanation in the same language as the user\'s question (' + LANG_NAME[lang] + '). Simple, confident, respectful, no jargon (explain any technical term in brackets).',
    '- Use these markdown headings in this order, skipping any that do not apply:',
    '### ✅ Direct Answer — the final answer in 1–3 lines, key figure in bold.',
    '### 🧮 Calculation — only when numbers are involved: steps or a small table.',
    '### 📘 Relevant Rule — chapter and section, with [[id]].',
    '### 📜 What the Rule Says — 1–2 short exact quotes as > blockquotes, each with [[id]].',
    '### 💡 In Simple Words — practical meaning for the user\'s situation, with a small example if useful.',
    '### ⚠️ Important — conditions, exceptions, limits; say rules may have been revised after 2024 when relevant.',
    '### ✍️ Draft — ONLY if the user asks for a representation/application: formal, respectful, factual, placeholders in [brackets], cite the rule; never guarantee an outcome.',
    '- Keep quotes exact; keep your interpretation clearly separate from the quoted rule. No preamble, no sign-off, no mention of being an AI model or any product name. Usually 150–320 words (longer only for drafts or multi-case calculations).'
  ].join('\n');
}

const FUNCTIONS = [
  { name: 'search_rules', description: 'Search the Central Government Rules (2024) rule book. Returns the most relevant passages with ids, chapter and section. Use English keywords from rule-book vocabulary.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Keywords, e.g. earned leave accumulation 300 days' } }, required: ['query'] } },
  { name: 'open_section', description: 'Read the full section that contains a passage id (from search_rules). Returns the section paragraph by paragraph, each with its own id for precise citation.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }
];

const hits = new Map(); // best-effort per-isolate limiter
function limited(ip, limit) {
  const day = new Date().toISOString().slice(0, 10), k = ip + '|' + day, n = (hits.get(k) || 0) + 1;
  hits.set(k, n); if (hits.size > 5000) hits.clear();
  return n > limit;
}
function validMessages(m) {
  if (!Array.isArray(m) || !m.length || m.length > 40) return false;
  if (JSON.stringify(m).length > 150000) return false;
  for (const x of m) {
    if (!x || (x.role !== 'user' && x.role !== 'assistant')) return false;
    if (typeof x.content === 'string') continue;
    if (!Array.isArray(x.content)) return false;
    for (const b of x.content) if (!b || !['text', 'tool_use', 'tool_result'].includes(b.type)) return false;
  }
  return m[0].role === 'user' && m[m.length - 1].role === 'user';
}

/* website format (Claude-style messages)  →  Gemini contents */
function toGemini(messages) {
  const names = {}; // tool_use id → function name
  return messages.map((m) => {
    const role = m.role === 'assistant' ? 'model' : 'user';
    if (typeof m.content === 'string') return { role, parts: [{ text: m.content || ' ' }] };
    const parts = [];
    for (const b of m.content) {
      if (b.type === 'text' && b.text) { const p = { text: b.text }; if (b._sig) p.thoughtSignature = b._sig; parts.push(p); }
      else if (b.type === 'tool_use') { names[b.id] = b.name; const p = { functionCall: { name: b.name, args: b.input || {} } }; if (b._sig) p.thoughtSignature = b._sig; parts.push(p); }
      else if (b.type === 'tool_result') {
        let result; try { result = JSON.parse(b.content); } catch (e) { result = { text: String(b.content || '') }; }
        if (b.is_error) result = { error: String(b.content || 'error') };
        parts.push({ functionResponse: { name: names[b.tool_use_id] || 'search_rules', response: { result } } });
      }
    }
    return { role, parts: parts.length ? parts : [{ text: ' ' }] };
  });
}
/* Gemini response  →  website format */
function fromGemini(data) {
  const cand = (data.candidates || [])[0];
  if (!cand || !cand.content) {
    const why = (data.promptFeedback && data.promptFeedback.blockReason) || (cand && cand.finishReason) || 'no answer';
    return { content: [{ type: 'text', text: 'Sorry, no answer could be generated for this question (' + why + '). Please rephrase it.' }], stop_reason: 'end_turn' };
  }
  const content = []; let n = 0, calls = 0;
  for (const p of cand.content.parts || []) {
    if (p.thought) continue;
    if (p.functionCall) { calls++; const b = { type: 'tool_use', id: 'gm_' + Date.now().toString(36) + '_' + (n++), name: p.functionCall.name, input: p.functionCall.args || {} }; if (p.thoughtSignature) b._sig = p.thoughtSignature; content.push(b); }
    else if (typeof p.text === 'string') { const b = { type: 'text', text: p.text }; if (p.thoughtSignature) b._sig = p.thoughtSignature; content.push(b); }
  }
  return { content, stop_reason: calls ? 'tool_use' : 'end_turn' };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
    const ok = allowed.includes(origin);
    const cors = { 'Access-Control-Allow-Origin': ok ? origin : (allowed[0] || 'null'), 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', 'Vary': 'Origin' };
    const reply = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (request.method === 'OPTIONS') return new Response(null, { status: ok ? 204 : 403, headers: cors });
    if (request.method !== 'POST') return reply({ error: 'Use POST' }, 405);
    if (!ok) return reply({ error: 'Origin not allowed' }, 403);
    if (!env.GEMINI_API_KEY) return reply({ error: 'Server not configured' }, 500);
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (limited(ip, +(env.DAILY_LIMIT_PER_IP || 60))) return reply({ error: 'Daily question limit reached. Please try again tomorrow.' }, 429);

    let body; try { body = await request.json(); } catch (e) { return reply({ error: 'Bad JSON' }, 400); }
    const lang = ['en', 'hi', 'hinglish'].includes(body && body.lang) ? body.lang : 'en';
    if (!validMessages(body && body.messages)) return reply({ error: 'Bad request' }, 400);

    const model = env.MODEL || 'gemini-3.7-flash';
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt(lang) }] },
        contents: toGemini(body.messages),
        tools: [{ functionDeclarations: FUNCTIONS }],
        generationConfig: { maxOutputTokens: 4000 }
      })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return reply({ error: (data.error && data.error.message) || 'Gemini error ' + r.status }, 502);
    return reply(fromGemini(data));
  }
};
