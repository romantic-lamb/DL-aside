// 곁방 (DL-aside) — 본체
// 본편 채팅을 건드리지 않고 OOC·QR 요청을 따로 돌리고, 결과를 보관해 두는 드림랜드 확장.
// 이 파일만 설치해도 동작하고, DL-aside.js(껍데기)로 설치하면 켤 때마다 최신 본체를 받아 온다.

export const manifest = {
  id: 'dl-aside',
  name: '곁방',
  version: '0.8.1',
  author: 'romantic-lamb',
  description: 'OOC·QR 요청을 본편 채팅 밖에서 따로 돌리고 결과를 보관해요. 골라 둔 QR은 본편에서 눌러도 곁방으로 빠져요. RP 프리셋 선택, HTML 결과, 번역 지원. /aside 로 열어요.',
};

const DEF_OPT = {
  n: 30,            // 본편 대화 개수 ('' = 전체, 0 = 넣지 않음)
  maxTokens: 4000,
  lore: true,       // 로어북 넣기
  after: true,      // 프리셋의 히스토리 뒤 블록(후반 지시문) 넣기
  quick: true,      // QR 누르면 바로 실행
  allSets: false,   // 이 채팅에 안 켜진 QR 세트도 보기
  divertOn: true,   // 본편 QR 줄에서 누른 QR 가운데 골라 둔 것을 곁방으로 돌리기
  divert: {},       // 곁방으로 돌릴 QR (버튼 id → true)
  divertShow: false, // 가로챈 QR을 돌릴 때 곁방 창 열기
  head: '[OOC: 롤플레이를 잠시 멈추고, 위 대화와 설정을 바탕으로 아래 요청에만 답해 주세요. 본편을 이어 쓰지 않습니다.]',
  presetByChat: {},
  connByChat: {},
  lang: '',         // 출력 언어 ('' = 지정 안 함)
  len: 'mid',       // 출력 길이: short | mid | long | custom
  lenCustom: 3000,  // '직접'일 때 최대 토큰
  look: 'auto',     // 색: auto | paper | night   // 채팅별로 고른 연결 (없으면 채팅방 연결)
};

const TR_SYSTEM = 'You are a professional literary translator. Output only the translation, with no preface or notes. Keep every HTML tag, attribute, CSS, script and Markdown marker exactly as it is and translate only the human-readable text.';
const TR_FALLBACK = 'Translate the text inside <text> into {{language}}. Keep the tone, forms of address and line breaks.\n\n<text>\n{{prompt}}\n</text>';

// 출력 길이: 최대 토큰과 함께 분량 지시문도 넣는다 (토큰만 줄이면 글이 중간에 끊긴다)
const LENS = {
  short: { name: '짧게', tokens: 2000, hint: 'Keep the answer short and to the point — a few short paragraphs at most.' },
  mid: { name: '보통', tokens: 0, hint: '' },
  long: { name: '길게', tokens: 8000, hint: 'Write at length, with rich and unhurried detail.' },
  custom: { name: '직접', tokens: 0, hint: '' },
};

// ───────── 스트리밍으로 받기
// 드림랜드의 api.ai.quick 은 답을 다 쓴 뒤 한꺼번에 받는다. 5분 동안 아무 글도 안 오면 드림랜드 서버가 연결을 끊어서 긴 답변이 사라진다.
// 그래서 곁방이 보낸 요청만 골라 스트리밍으로 바꿔 보내고, 온 조각을 모아 드림랜드가 기다리던 꼴(JSON)로 돌려준다.

/** 요청 본문을 스트리밍용으로 바꾼다. 모르는 꼴이면 null (그대로 보낸다) */
function toStream(url, body) {
  if (!body || typeof body !== 'object') return null;
  if (Array.isArray(body.contents)) {
    if (!/:generateContent(\?|$)/.test(url)) return null;
    return { kind: 'gem', url: url.replace(/:generateContent(\?|$)/, (_, q) => ':streamGenerateContent?alt=sse' + (q ? '&' : '')).replace(/&$/, ''), body };
  }
  if (!Array.isArray(body.messages) || body.stream === true) return null;
  if (/:rawPredict$/.test(url)) return { kind: 'anth', url: url.replace(/:rawPredict$/, ':streamRawPredict'), body: { ...body, stream: true } };
  if (/\/messages(\?|$)/.test(url)) return { kind: 'anth', url, body: { ...body, stream: true } };
  if (/\/chat\/completions(\?|$)/.test(url)) return { kind: 'oai', url, body: { ...body, stream: true } };
  return null;
}

/** 스트리밍 조각을 모은다. 중간에 끊기면 받은 데까지와 cut 을 돌려준다 */
async function collect(res, kind, onText) {
  const out = { text: '', think: '', finish: '', usage: undefined, block: undefined, err: '', cut: false, why: '' };
  let over = false;
  const str = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.map((x) => (x && x.text) || '').join('') : '');
  const eat = (data) => {
    if (data === '[DONE]') { over = true; return; }
    let j; try { j = JSON.parse(data); } catch (e) { return; }
    if (Array.isArray(j)) j = j[0] || {};
    if (j.error) { out.err = (typeof j.error === 'string' ? j.error : j.error.message) || JSON.stringify(j.error); return; }
    if (kind === 'oai') {
      const c = (j.choices || [])[0] || {}, d = c.delta || c.message || {};
      out.text += str(d.content); out.think += str(d.reasoning_content || d.reasoning || d.reasoning_text);
      if (c.finish_reason) { out.finish = c.finish_reason; over = true; }
      if (j.usage) out.usage = j.usage;
    } else if (kind === 'gem') {
      const c = (j.candidates || [])[0] || {};
      for (const p of (c.content && c.content.parts) || []) { if (p.thought) out.think += p.text || ''; else out.text += p.text || ''; }
      if (c.finishReason) { out.finish = c.finishReason; over = true; }
      if (j.promptFeedback && j.promptFeedback.blockReason) { out.block = j.promptFeedback; over = true; }
      if (j.usageMetadata) out.usage = j.usageMetadata;
    } else {
      const d = j.delta || {};
      if (j.type === 'content_block_delta') { out.text += d.text || ''; out.think += d.thinking || ''; }
      if (j.type === 'message_start' && j.message) out.usage = j.message.usage;
      if (j.type === 'message_delta') { if (d.stop_reason) { out.finish = d.stop_reason; over = true; } if (j.usage) out.usage = { ...(out.usage || {}), ...j.usage }; }
      if (j.type === 'message_stop') over = true;
    }
  };
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '', data = [];
  const line = (l) => {
    if (l.startsWith('data:')) data.push(l.slice(5).replace(/^ /, ''));
    else if (l === '' && data.length) { eat(data.join('\n')); data = []; }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buf += done ? dec.decode() : dec.decode(value, { stream: true });
      const ls = buf.split(/\r?\n/); buf = ls.pop();
      ls.forEach(line);
      onText(out);
      if (done) break;
    }
    line(buf); line('');
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    out.why = (e && e.message) || String(e);
  }
  out.cut = !over || !!out.err;
  return out;
}

/** 모은 답을 스트리밍이 아닐 때의 응답 꼴로 */
function toJson(kind, o) {
  if (kind === 'oai') return { choices: [{ message: { role: 'assistant', content: o.text, reasoning_content: o.think || undefined }, finish_reason: o.finish || 'stop' }], usage: o.usage };
  if (kind === 'gem') return { candidates: [{ content: { role: 'model', parts: [...(o.think ? [{ text: o.think, thought: true }] : []), { text: o.text }] }, finishReason: o.finish || undefined }], promptFeedback: o.block, usageMetadata: o.usage };
  return { content: [...(o.think ? [{ type: 'thinking', thinking: o.think }] : []), { type: 'text', text: o.text }], stop_reason: o.finish || 'end_turn', usage: o.usage };
}

/** 연결은 멀쩡한데 모델이 글을 다 쓰지 않고 멈춘 까닭 ('' = 제대로 끝남) */
function stopNote(finish) {
  const f = String(finish || '').toLowerCase();
  if (!f || /^(stop|end_turn|stop_sequence|eos|tool_calls|tool_use|finish_reason_unspecified)$/.test(f)) return '';
  if (/^(length|max_tokens|model_context_window_exceeded)$/.test(f)) return '최대 토큰에 닿아서 멈췄어요';
  if (/safety|filter|prohibited|blocklist|spii|recitation|refusal/.test(f)) return `모델의 필터가 멈췄어요 (${finish})`;
  return `모델이 중간에 멈췄어요 (${finish})`;
}

/** 이어 쓴 글을 앞 글에 붙인다: 되풀이한 부분과 다시 연 코드 펜스를 걷어 내고, 사라진 띄어쓰기를 살린다 */
function joinText(head, more, gap) {
  const fences = (head.match(/^\s*```/gm) || []).length;
  if (fences % 2) {
    const m = more.match(/^\s*```([\w-]*)[ \t]*\n/);
    // 이름 없는 ``` 는 앞의 코드를 닫는 것일 수 있다: 뒤에 짝이 있을 때만 다시 연 것으로 본다
    if (m && (m[1] || (more.match(/^\s*```/gm) || []).length % 2 === 0)) { more = more.slice(m[0].length); gap = gap || '\n'; }
  }
  for (let k = Math.min(600, head.length, more.length); k >= 6; k--) {
    if (head.endsWith(more.slice(0, k))) return head + more.slice(k);
  }
  if (gap) return head + gap + more;
  return head + (/[.!?…"”’*~)]$/.test(head) && !/^[\s.,!?…"”’*~)<]/.test(more) ? ' ' : '') + more;
}

/** 코드 블록에 통째로 싸여 온 소설 글이면 펜스만 벗긴다 (그대로 두면 코드처럼 한 줄로 길게 잘려 보인다). 상태창 · HTML · 코드는 그대로 둔다 */
function unfence(text) {
  const lines = String(text).split('\n'), out = [];
  const isProse = (lang, body) => {
    if (!/^(|text|txt|plaintext|plain|markdown|md|html|xml)$/i.test(lang)) return false;
    const t = body.join('\n');
    if (/<\/?[a-z][^>]*>/i.test(t)) return false;
    const paras = body.filter((l) => l.trim().length >= 40 && !/[;{}]\s*$/.test(l.replace(/\{\{[^{}]*\}\}/g, '')));
    return paras.length >= 2 && paras.join('').length > t.length * 0.5;
  };
  for (let i = 0; i < lines.length;) {
    const m = lines[i].match(/^\s*(```+|~~~+)\s*(.*?)\s*$/);
    if (!m) { out.push(lines[i++]); continue; }
    const close = new RegExp('^\\s*' + m[1][0] + '{' + m[1].length + ',}\\s*$');
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    const body = lines.slice(i + 1, j);
    if (isProse(m[2], body)) out.push('', ...body, ''); else out.push(...lines.slice(i, j + 1));
    i = j + 1;
  }
  return out.join('\n');
}

const CONT = '[CONTINUE: The text inside <answer_so_far> is your own answer to the request above. It was cut off before it was finished. Write only what comes next, starting exactly at the point where it stops, even in the middle of a sentence or of code. Keep the same language, style, format and markup. Do not repeat anything already written, do not restart, and add no preface, note or new code fence. Keep the same pace and level of detail as before: do not summarize or rush to wrap up because the text so far is already long.]';
// 문장이 끝난 자리에서 이어 쓸 때: 끝난 것처럼 보여도 이야기가 덜 끝났을 수 있다
// 이어쓰기에 사용자가 적은 지침·전개. 앞의 이어쓰기 지시보다 뒤에 두어 더 무겁게 읽히게 한다
const dirNote = (dir) => `\n\n<direction>\n${dir}\n</direction>\n\n[DIRECTION: <direction> is what the reader wants from this next part: plot developments, instructions, or both. Follow it. Work plot developments into the text naturally from the point where it stops, and write them out in full rather than mentioning them in passing. Where it conflicts with the original request or with the instructions above about what to write next, <direction> wins. Do not quote it or comment on it.]`;
const MORE = '[CONTINUE: The text inside <answer_so_far> is what you have written so far in answer to the request above. It is NOT complete, even if its last lines read like an ending. Check the request: if anything it asks for has not been written yet, or the story has not reached its conclusion, write that next. Otherwise carry on with new scenes, events and dialogue, or new sections, as fits the kind of answer. Follow on directly from the last line. Make this part as long and as detailed as a full answer of its own, at the same pace as before; do not let the length already written shorten it. Keep the same language, style, format and markup. Do not repeat, summarize or restart what is already written, do not skip ahead or rush to wrap up, and add no preface or note.]';
/** 문장 중간에서 끝났나 (끊김 표시가 없던 예전 답변도 알아본다) */
const isOpen = (t) => !/[.!?。！？…~”’"'」』）)\]}>*`]\s*$/.test(t);

/** fn 이 도는 동안, 본문에 tail 이 든 모델 요청만 스트리밍으로 바꿔 보낸다. info 에 받은 양과 끊김을 적는다 */
async function withStream(tail, info, onText, fn) {
  const prev = window.fetch;
  const key = JSON.stringify(String(tail).trim().slice(-160)).slice(1, -1);
  let on = true;
  const mine = async (input, init) => {
    let req = null, proxied = false, st = null;
    try {
      if (on && typeof input === 'string' && init && typeof init.body === 'string' && String(init.method || '').toUpperCase() === 'POST') {
        proxied = input === '/api/proxy';
        if (proxied || /^https?:\/\//i.test(input)) {
          const j = JSON.parse(init.body);
          const url = proxied ? j.url : input, inner = proxied ? (typeof j.body === 'string' ? JSON.parse(j.body) : j.body) : j;
          if (typeof url === 'string' && JSON.stringify(inner || '').includes(key)) { st = toStream(url, inner); req = j; }
        }
      }
    } catch (e) { st = null; }
    if (!st) return prev.call(window, input, init);
    const res = proxied
      ? await prev.call(window, input, { ...init, body: JSON.stringify({ ...req, url: st.url, body: typeof req.body === 'string' ? JSON.stringify(st.body) : st.body }) })
      : await prev.call(window, st.url, { ...init, body: JSON.stringify(st.body) });
    if (!res.ok) { // 스트리밍을 안 받는 곳이면 원래대로 한 번 더
      if ([400, 404, 405, 422].includes(res.status) && /stream/i.test(await res.clone().text().catch(() => ''))) return prev.call(window, input, init);
      return res;
    }
    if (!res.body || !/event-stream/i.test(res.headers.get('content-type') || '')) return res;
    info.err = ''; info.cut = ''; info.stop = '';
    const o = await collect(res, st.kind, (x) => onText(x));
    if (init.signal && init.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
    if (o.cut) {
      const why = o.err || o.why || '모델 쪽 연결이 답변을 끝내기 전에 끊겼어요';
      if (!o.text.trim()) { info.err = why; return new Response(JSON.stringify({ error: { message: why } }), { status: 424, headers: { 'Content-Type': 'application/json' } }); }
      info.cut = why;
    }
    else info.stop = stopNote(o.finish);
    info.lead = (o.text.match(/^\s*/) || [''])[0]; info.trail = (o.text.match(/\s*$/) || [''])[0];
    if (o.finish === 'refusal' && o.text.trim()) o.finish = 'end_turn'; // 받은 글 뒤에 거절 안내가 붙어 이어쓰기를 망치지 않게
    return new Response(JSON.stringify(toJson(st.kind, o)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  window.fetch = mine;
  try { return await fn(); } finally { on = false; if (window.fetch === mine) window.fetch = prev; }
}

const TR_CONT = '[CONTINUE: <translation_so_far> is your translation of the text above up to the point where it was cut off. Write only the rest of the translation, starting exactly where it stops. Do not repeat anything and add no note or new code fence.]';

/** 긴 글을 번역하기 좋게 나눈다: 문단 사이에서만, 코드 블록이나 HTML 덩어리 안에서는 나누지 않는다 → [{ t, sep }] */
function splitText(text, soft = 5000, hard = 8000) {
  text = String(text).trim();
  if (text.length <= hard) return [{ t: text, sep: '' }];
  const out = [];
  let buf = [], size = 0, fence = '', depth = 0;
  const push = (sep) => { const t = buf.join('\n').trim(); if (t) out.push({ t, sep }); buf = []; size = 0; };
  for (const l of text.split('\n')) {
    const m = l.match(/^\s*(```+|~~~+)(.*)$/);
    if (m && !fence) fence = m[1];
    else if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = '';
    else if (!fence) depth = Math.max(0, depth + (l.match(/<(div|table|style|script|section|details|svg|html|ul|ol)\b/gi) || []).length - (l.match(/<\/(div|table|style|script|section|details|svg|html|ul|ol)\s*>/gi) || []).length);
    buf.push(l); size += l.length + 1;
    if (fence || depth) continue;
    if (!l.trim() && size >= soft) push('\n\n'); else if (size >= hard) push('\n');
  }
  push('');
  // 마지막 조각이 너무 짧으면 앞에 붙인다
  if (out.length > 1 && out[out.length - 1].t.length < 800) { const z = out.pop(), y = out[out.length - 1]; y.t += y.sep + z.t; y.sep = ''; }
  return out;
}

/** 이어 쓴 글이면, 앞부분을 이미 번역해 둔 버전을 찾아 그 번역을 그대로 쓴다 → { n: 원문에서 건너뛸 길이, t: 그 번역 } */
function trHead(vers, ver) {
  let best = null;
  for (const v of vers) if (v !== ver && v.tr && v.text.length < ver.text.length && ver.text.startsWith(v.text) && (!best || v.text.length > best.text.length)) best = v;
  if (!best) return null;
  const src = best.text;
  // 코드 블록이나 HTML 한가운데서 끊긴 글은 나눠 번역하면 깨질 수 있다
  if ((src.match(/^\s*(```|~~~)/gm) || []).length % 2 || /<(!doctype|html|body|style|script)\b/i.test(src)) return null;
  if (!isOpen(src) && /^\s*\n/.test(ver.text.slice(src.length))) return { n: src.length, t: best.tr };
  // 문단 중간에서 이어졌으면 걸친 문단은 통째로 다시 번역한다 (앞뒤 번역의 문단 수가 맞을 때만)
  const at = src.lastIndexOf('\n\n'), to = best.tr.lastIndexOf('\n\n');
  const count = (t) => t.trim().split(/\n\s*\n/).length;
  if (at > 0 && to > 0 && count(src) === count(best.tr)) return { n: at + 2, t: best.tr.slice(0, to) };
  return isOpen(src) ? null : { n: src.length, t: best.tr };
}

export function activate(api) {
  const S = api.data;
  let opt = { ...DEF_OPT };
  let items = [];
  let ov = null, bodyEl = null, tab = 'run', viewing = null, job = null, draft = '', fail = null;
  const frames = new Map(); // contentWindow → { el, html }

  const ready = (async () => {
    opt = { ...DEF_OPT, ...((await api.store.get('opt', null)) || {}) };
    items = (await api.store.get('items', [])) || [];
    fail = (await api.store.get('fail', null)) || null;
  })();
  const saveOpt = () => api.store.set('opt', opt);
  const saveItems = () => api.store.set('items', items);

  /** 실패 이유를 창에 남겨 둔다 (알림은 금방 사라진다) */
  function setFail(f) { fail = f; Promise.resolve(api.store.set('fail', f)).catch(() => {}); }
  function failed(e, info, f) {
    console.error('[곁방]', e);
    const msg = info.err || (e && e.message) || String(e);
    setFail({ ...f, msg, at: Date.now() });
    toast((f.kind === 'tr' ? '번역 실패: ' : '실패: ') + msg, 'err');
  }
  /** 받는 중인 글자 수를 상태 줄에만 고쳐 쓴다 */
  function progress(j, o, base) {
    if (job !== j) return;
    j.got = (base || 0) + o.text.length; j.think = !!o.think;
    if (ov) for (const n of ov.querySelectorAll('.dla-spin')) n.textContent = jobText();
  }

  // ───────── 작은 도구들
  function el(tag, attrs, ...kids) {
    const [name, ...cls] = tag.split('.');
    const n = document.createElement(name || 'div');
    if (cls.length) n.className = cls.join(' ');
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k === 'value') n.value = v;
      else if (k === 'checked') n.checked = !!v;
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat(Infinity)) if (c != null && c !== false) n.append(c);
    return n;
  }
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const textOf = (m) => (m && m.swipes && m.swipes[m.sw] && m.swipes[m.sw].text) || '';
  const when = (t) => new Date(t).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };
  const toast = (t, kind) => { try { api.toast(t, kind); } catch (e) { console.log('[곁방]', t); } };

  function cur() {
    let c = null;
    try { c = api.chat.current(); } catch (e) { /* 채팅 밖 */ }
    const chat = (c && c.chat) || null;
    const msgs = (c && c.msgs) || [];
    const chars = chat ? (chat.charIds || []).map((id) => S.get('chars', id)).filter(Boolean) : [];
    let persona = null;
    try { persona = chat ? S.persona(chat) : null; } catch (e) { /* 없음 */ }
    return { chat, msgs, chars, char: chars[0] || null, persona };
  }
  function chatName(chat) {
    try { if (api.chat.roomName) return api.chat.roomName(chat); } catch (e) { /* 무시 */ }
    return (chat && chat.name) || '채팅';
  }

  // ───────── 프롬프트 조립 (선택한 RP 프리셋의 블록을 그대로 따라감)
  function macro(text, ctx) {
    if (!text) return '';
    try { return api.ai.macro(text, ctx); } catch (e) {
      return String(text).replace(/\{\{user\}\}/gi, ctx.user || '').replace(/\{\{char\}\}/gi, ctx.char || '');
    }
  }
  function loreHits(c, scan) {
    const ids = new Set([...(S.settings.activeLore || []), ...((c.chat && c.chat.loreIds) || []), ...((c.persona && c.persona.loreIds) || [])]);
    for (const ch of c.chars) for (const id of ch.loreIds || []) ids.add(id);
    const low = scan.toLowerCase();
    const out = { before: [], after: [], etc: [] };
    let budget = 16000;
    const hit = (keys) => (keys || []).some((k) => k && low.includes(String(k).toLowerCase()));
    for (const id of ids) {
      const book = S.get('lore', id);
      if (!book) continue;
      const list = (book.entries || []).filter((e) => e.enabled !== false && e.content && (e.constant || (!e.useRegex && hit(e.keys))));
      list.sort((a, b) => (a.order || 0) - (b.order || 0));
      for (const e of list) {
        if (budget - e.content.length < 0) continue;
        budget -= e.content.length;
        (out[e.position] || out.etc).push(e.content);
      }
    }
    return out;
  }
  function build(request, preset) {
    const c = cur();
    if (!c.chat) throw new Error('채팅방을 먼저 열어 주세요.');
    const all = c.msgs.filter((m) => !m.hidden && textOf(m).trim());
    const n = opt.n === '' || opt.n == null ? all.length : Math.max(0, Number(opt.n) || 0);
    const hist = n ? all.slice(-n) : [];
    const ch = c.char || {};
    const user = (c.persona && c.persona.name) || 'User';
    const ctx = {
      user, char: ch.name || '', group: c.chars.map((x) => x.name).join(', '),
      persona: (c.persona && c.persona.description) || '', description: ch.description || '',
      personality: ch.personality || '', scenario: ch.scenario || '', mesExamples: ch.mesExample || '',
      input: request, chat: c.chat, vars: (c.chat && c.chat.vars) || {},
    };
    const mx = (t) => macro(t, ctx);
    const scan = hist.slice(-8).map(textOf).join('\n') + '\n' + request;
    const lore = opt.lore ? loreHits(c, scan) : { before: [], after: [], etc: [] };
    const over = preset.params && preset.params.cardOverrides;
    const value = (b) => {
      switch (b.kind) {
        case 'text': return mx(b.content);
        case 'main': return mx(over && ch.systemPrompt ? ch.systemPrompt : b.content);
        case 'jailbreak': return mx(over && ch.postHistory ? ch.postHistory : b.content);
        case 'worldInfoBefore': return mx(lore.before.join('\n\n'));
        case 'worldInfoAfter': return mx(lore.after.concat(lore.etc).join('\n\n'));
        case 'personaDescription': return mx(ctx.persona);
        case 'charDescription': return mx(c.chars.map((x) => x.description).filter(Boolean).join('\n\n'));
        case 'charPersonality': return mx(ch.personality);
        case 'scenario': return mx(ch.scenario);
        case 'dialogueExamples': return mx(String(ch.mesExample || '').replace(/<START>/gi, '').trim());
        case 'summary': return mx(c.chat.summary);
        default: return '';
      }
    };
    const before = [], after = [];
    let seenHist = false, skipped = 0;
    for (const b of preset.blocks || []) {
      if (b.enabled === false) continue;
      if (b.kind === 'chatHistory') { seenHist = true; continue; }
      if (b.when) { skipped++; continue; } // 조건부 블록은 확장에서 판정할 수 없어 뺀다
      let v = value(b);
      if (v && b.content && b.kind !== 'text' && b.kind !== 'main' && b.kind !== 'jailbreak' && b.content.includes('{{slot}}')) v = mx(b.content).replace('{{slot}}', v);
      if (!v || !v.trim()) continue;
      if (b.wrapTag) v = `<${b.wrapTag}>\n${v}\n</${b.wrapTag}>`;
      const late = seenHist || (b.depth != null && b.depth !== '');
      (late ? after : before).push(v.trim());
    }
    const lines = hist.map((m) => `${m.name || (m.role === 'user' ? user : ch.name || 'Assistant')}: ${textOf(m).trim()}`);
    const parts = [];
    if (lines.length) parts.push(`<chat_history>\n${lines.join('\n\n')}\n</chat_history>`);
    if (opt.after && after.length) parts.push(after.join('\n\n'));
    const lang = String(opt.lang || '').trim();
    const langLine = lang ? `\n\n[Output language: write the whole answer in ${lang}. If the answer contains HTML/CSS/code, keep the code as it is and write only the visible text in ${lang}.]` : '';
    const lenHint = (LENS[opt.len] || LENS.mid).hint;
    const lenLine = lenHint ? `\n\n[Length: ${lenHint}]` : '';
    parts.push(`${mx(opt.head)}\n\n<request>\n${mx(request)}\n</request>${lenLine}${langLine}`.trim());
    return { system: before.join('\n\n') || `You are ${ch.name || 'the character'}'s author.`, user: parts.join('\n\n'), count: hist.length, skipped, c };
  }

  // ───────── 실행
  function maxOut() {
    const l = LENS[opt.len] || LENS.mid;
    const t = opt.len === 'custom' ? Number(opt.lenCustom) : l.tokens || Number(opt.maxTokens);
    return Math.max(256, t || 4000);
  }
  function presetFor(chat) {
    const id = chat && opt.presetByChat[chat.id];
    let p = id ? S.get('presets', id) : null;
    if (!p) { try { p = S.presetFor(chat); } catch (e) { p = null; } }
    return p || S.preset();
  }
  function chatConn(chat) { try { return S.connFor(chat) || S.conn(); } catch (e) { return S.conn(); } }
  function connFor(chat) {
    const id = chat && (opt.connByChat || {})[chat.id];
    return (id && S.get('conns', id)) || chatConn(chat);
  }

  /** from 을 주면 그 버전의 글 뒤를 이어 써서 새 버전으로 넣는다 (원래 글은 그대로 남는다) */
  async function run(request, label, into, from, dir) {
    await ready;
    if (job) return toast('이미 돌리는 중이에요.', 'err');
    request = String(request || '').trim();
    if (!request) return toast('요청을 적어 주세요.', 'err');
    let built, preset;
    try { preset = presetFor(cur().chat); built = build(request, preset); } catch (e) { return toast(e.message, 'err'); }
    const unfinished = !!from && (!!from.cut || isOpen(from.text));
    if (from) built.user += `\n\n<answer_so_far>\n${from.text}\n</answer_so_far>\n\n${unfinished ? CONT : MORE}${dir ? dirNote(dir) : ''}`;
    const ac = new AbortController();
    job = { ac, label: label || cut(request, 24), kind: 'gen', itemId: into ? into.id : null, cont: !!from };
    setFail(null);
    const mineJob = job, info = {};
    paint();
    try {
      const temp = preset.params && preset.params.temperature;
      const conn = connFor(built.c.chat);
      let text = await withStream(built.user, info, (o) => progress(mineJob, o), () => api.ai.quick(built.system, built.user, {
        maxTokens: maxOut(), signal: ac.signal,
        conn, temp: temp == null ? undefined : temp,
      }));
      if (!text) throw new Error('빈 응답이 왔어요.');
      const added = from ? text.length : 0;
      if (from) text = joinText(from.text, text, unfinished ? from.trail || info.lead || '' : '\n\n');
      const ver = { text, at: Date.now(), model: (conn && conn.model) || '', cut: info.cut || info.stop || undefined };
      if (ver.cut && info.trail) ver.trail = info.trail;
      if (added) ver.added = added;
      if (from && dir) ver.dir = dir;
      if (from) contBox = null;
      let it = into;
      if (it) { it.vers.push(ver); it.cur = it.vers.length - 1; }
      else {
        it = {
          id: uid(), chatId: built.c.chat.id, chatName: chatName(built.c.chat), charName: (built.c.char && built.c.char.name) || '',
          label: label || '', req: request, preset: preset.name, vers: [ver], cur: 0, fav: false, at: Date.now(),
        };
        items.unshift(it);
      }
      await saveItems();
      viewing = it.id; draft = '';
      if (ver.cut) toast('답변이 중간에 끊겼어요. 결과의 “이어쓰기”로 뒤를 이어 쓸 수 있어요.', 'err');
      if (!ov || ov.hidden) {
        const id = it.id;
        toast(el('span', {}, `곁방: “${job.label}” 완성 `, el('button.dla-toastbtn', { type: 'button', onclick: () => { viewing = id; open('box'); } }, '보기')), 'ok');
      }
    } catch (e) {
      if (e && e.name !== 'AbortError') failed(e, info, { kind: 'gen', label: mineJob.label, name: label || '', req: request, chatId: built.c.chat.id, itemId: into ? into.id : null, ver: from ? into.vers.indexOf(from) : null, dir: dir || '' });
    } finally { job = null; paint(); }
  }

  function goOn(it, at, dir) {
    const from = it.vers[at == null ? it.cur : at];
    if (!from) return toast('이어 쓸 글을 찾지 못했어요.', 'err');
    const c = cur().chat;
    if (!c || c.id !== it.chatId) return toast('이 결과를 만든 채팅방에서만 이어 쓸 수 있어요.', 'err');
    run(it.req, it.label, it, from, String(dir || '').trim());
  }

  /** 이어쓰기 칸: 지침이나 보고 싶은 전개를 적는다 (비워도 된다) */
  let contBox = null; // { id, ver, text }
  function askGoOn(it) {
    const ver = it.vers[it.cur];
    // 지침대로 쓰다가 끊긴 글이면 그 지침을 다시 채워 둔다
    if (!contBox || contBox.ver !== ver) contBox = { id: it.id, ver, text: (ver.cut && ver.dir) || '' };
    paint();
    const t = ov && ov.querySelector('.dla-cont textarea');
    if (t) { t.focus({ preventScroll: true }); t.scrollIntoView({ block: 'center' }); }
  }
  function contForm(it, ver) {
    if (!contBox || contBox.ver !== ver || (job && job.itemId === it.id)) return null;
    const ta = el('textarea.dla-in.dla-ta', { rows: '4', 'aria-label': '이어쓰기 지침', placeholder: '보고 싶은 전개나 지침 (비워 두면 그냥 이어 써요)\n예: 다음 날 아침 들키는 장면, 대화 위주로', oninput: () => { contBox.text = ta.value; } });
    ta.value = contBox.text;
    return el('div.dla-cont', {}, ta, el('div.dla-row', {},
      el('button.dla-btn.dla-main', { type: 'button', onclick: () => goOn(it, it.vers.indexOf(ver), ta.value) }, '이어서 쓰기'),
      el('button.dla-btn', { type: 'button', onclick: () => { contBox = null; paint(); } }, '취소')));
  }

  // ───────── 번역 (드림랜드 번역 설정·지시문·번역용 연결을 그대로 씀)
  function fillTr(tpl, v) {
    let t = String(tpl || '');
    t = t.replace(/\{\{#if\s+[^}]*\}\}([\s\S]*?)\{\{\/if\}\}/g, (_, inner) => (inner.split('{{else}}')[1] || ''));
    t = t.replace(/\{\{#each[^}]*\}\}[\s\S]*?\{\{\/each\}\}/g, '');
    const had = /\{\{(prompt|text)\}\}/.test(t);
    t = t.replace(/\{\{(language|korean)\}\}/g, v.language).replace(/\{\{(user)\}\}/g, v.user).replace(/\{\{(char)\}\}/g, v.char)
      .replace(/\{\{(name|context)\}\}/g, '').replace(/\{\{chat_\d+\}\}/g, '');
    const parts = t.split(/\{\{(?:prompt|text)\}\}/);
    return had ? parts.join(v.text) : `${t}\n\n<text>\n${v.text}\n</text>`;
  }
  /** full = 앞부분 번역을 물려받지 않고 처음부터 */
  async function translate(it, full) {
    const ver = it.vers[it.cur];
    if (ver.tr) { ver.showTr = !ver.showTr; await saveItems(); return paint(); }
    if (job) return toast('다른 작업이 끝난 뒤에 해 주세요.', 'err');
    const c = cur();
    const tc = S.settings.translate || {};
    const list = tc.presets || [];
    const tp = list.find((p) => p.id === tc.preset) || list[0];
    const tpl = (tp && tp.content) || (tc.prompt ? `${tc.prompt}\n\n<text>\n{{prompt}}\n</text>` : TR_FALLBACK);
    const fill = (text) => fillTr(tpl, { language: tc.lang || '한국어', text, user: (c.persona && c.persona.name) || '', char: it.charName || '' });
    let conn = null;
    try { conn = S.helperConn('translate', c.chat); } catch (e) { conn = null; }
    const ac = new AbortController();
    job = { ac, label: '번역', kind: 'tr', itemId: it.id };
    setFail(null);
    const mineJob = job;
    let info = {};
    const head = ver.trPart ? ver.trFrom || null : full ? null : trHead(it.vers, ver);
    const rest = head ? ver.text.slice(head.n) : ver.text;
    const parts = splitText(rest), done = Array.isArray(ver.trPart) && ver.trPart.length < parts.length ? ver.trPart.slice() : [];
    const ask = (prompt, base) => {
      info = {};
      return withStream(prompt, info, (o) => progress(mineJob, o, base), () => api.ai.quick(TR_SYSTEM, prompt, {
        maxTokens: Math.min(200000, Math.max(256, Number(tc.maxTokens) || 20000)), signal: ac.signal, conn: conn || undefined, temp: 0.3, lowThink: true,
      }));
    };
    /** 한 조각 번역. 최대 토큰이나 연결 문제로 끊기면 멈춘 자리부터 이어 받는다 */
    const one = async (src, base) => {
      const last = done.length ? done[done.length - 1] : head ? head.t : '';
      const before = last ? `[CONTEXT: The text below is one part of a longer text. The translation of the part just before it ends like this. Keep names, forms of address and tone consistent with it, and do not output it.]\n<previous_translation>\n${last.slice(-600)}\n</previous_translation>\n\n` : '';
      const prompt = before + fill(src);
      let out = (await ask(prompt, base)) || '';
      for (let n = 0; info.cut || info.stop; n++) {
        if (info.stop && !/^최대 토큰/.test(info.stop)) throw new Error('번역이 중간에 멈췄어요: ' + info.stop);
        if (n >= 5) throw new Error('번역이 자꾸 끊겨요: ' + (info.cut || info.stop));
        const gap = info.trail || '';
        const more = (await ask(`${prompt}\n\n<translation_so_far>\n${out}\n</translation_so_far>\n\n${TR_CONT}`, base + out.length)) || '';
        out = joinText(out, more, gap || info.lead || '');
      }
      if (!tp || tp.filter !== false) { // 통째로 코드 펜스에 싸여 오면 벗긴다
        const m = out.trim().match(/^```[\w-]*\n([\s\S]*?)\n```$/);
        if (m && !src.startsWith('```')) out = m[1];
      }
      if (!out.trim()) throw new Error('빈 번역이 왔어요.');
      return out.trim();
    };
    try {
      while (done.length < parts.length) {
        job.step = [head ? '이어 쓴 부분' : '', parts.length > 1 ? `${done.length + 1}/${parts.length}` : ''].filter(Boolean).join(' ');
        paint();
        done.push(await one(parts[done.length].t, done.join('').length));
        if (done.length < parts.length) { ver.trPart = done.slice(); ver.trFrom = head || undefined; await saveItems(); }
      }
      const body = done.map((t, i) => t + parts[i].sep).join('').trim();
      const gap = head ? (ver.text.slice(0, head.n).match(/\s*$/)[0] + rest.match(/^\s*/)[0]) || ' ' : '';
      ver.tr = head ? head.t.trimEnd() + gap + body : body; ver.showTr = true;
      delete ver.trPart; delete ver.trFrom;
      await saveItems();
    } catch (e) {
      if (e && e.name !== 'AbortError') failed(e, info, { kind: 'tr', label: it.label || cut(it.req, 24), itemId: it.id });
    } finally { job = null; paint(); }
  }

  // ───────── 결과 그리기 (글은 드림랜드 렌더러, HTML은 드림랜드 /frame 안에서)
  const looksPage = (s) => /<!doctype|<html[\s>]|<body[\s>]|<head[\s>]|<script[\s>]/i.test(s) || (/<style[\s>]/i.test(s) && /<(div|section|main|table)[\s>]/i.test(s));
  function frame(html) {
    const f = el('iframe.dla-frame', {
      sandbox: 'allow-scripts allow-popups allow-forms allow-modals', referrerpolicy: 'no-referrer',
      src: new URL('/frame', location.origin).href,
    });
    f.addEventListener('load', () => { if (f.contentWindow) frames.set(f.contentWindow, { el: f, html }); });
    return f;
  }
  function onMsg(e) {
    const f = frames.get(e.source);
    if (!f || !e.data || typeof e.data !== 'object') return;
    if (!f.el.isConnected) return void frames.delete(e.source);
    if ('dlFrameReady' in e.data) e.source.postMessage({ dlHtml: f.html, init: { script: true } }, '*');
    else if (typeof e.data.h === 'number') f.el.style.height = Math.min(6000, Math.max(40, e.data.h)) + 'px';
  }
  window.addEventListener('message', onMsg);
  function prose(text) {
    const d = el('div.dla-prose');
    try { d.innerHTML = api.render(text, { bubbles: false, style: 'novel' }); } catch (e) { d.textContent = text; }
    return d;
  }
  function renderText(text, forceHtml) {
    const box = el('div.dla-out');
    if (forceHtml) { box.append(frame(text.replace(/^```[\w-]*\n|\n```\s*$/g, ''))); return box; }
    text = unfence(text);
    let last = 0, any = false;
    const re = /```([\w-]*)\n([\s\S]*?)```/g;
    for (let m; (m = re.exec(text));) {
      if (!(/^(html|xml|)$/i.test(m[1]) && looksPage(m[2]))) continue;
      const pre = text.slice(last, m.index).trim();
      if (pre) box.append(prose(pre));
      box.append(frame(m[2]));
      last = m.index + m[0].length; any = true;
    }
    if (!any && looksPage(text)) { box.append(frame(text)); return box; }
    const rest = text.slice(last).trim();
    if (rest) box.append(prose(rest));
    return box;
  }

  // ───────── QR 읽기 (드림랜드 QR 저장소: settings.qr.sets)
  function qrRaw(chat, all) {
    const q = S.settings.qr || {};
    let sets = Array.isArray(q.sets) ? q.sets.slice() : [];
    if (!q.migrated && Array.isArray(S.settings.quick) && S.settings.quick.length) {
      sets.push({ id: 'legacy', name: 'QR', scope: 'global', on: true, items: S.settings.quick.map((x, i) => ({ id: 'q' + i, label: x.label, text: x.text, kind: 'send' })) });
    }
    if (!all) {
      const off = (chat && chat.qrOff) || [];
      sets = sets.filter((s) => s.on !== false && !off.includes(s.id) && !off.includes(s.name) && (
        s.scope === 'char' ? (s.charIds || []).some((id) => ((chat && chat.charIds) || []).includes(id))
          : s.scope === 'chat' ? (s.chatIds || []).includes(chat && chat.id) : true));
    }
    return sets;
  }
  function qrSets(chat, all = opt.allSets) {
    return qrRaw(chat, all).map((s) => ({ name: s.name, items: (s.items || []).filter((i) => !i.hidden && i.text) })).filter((s) => s.items.length);
  }
  function qrText(item) {
    const t = String(item.text || '').trim();
    if (item.kind !== 'script' && !t.startsWith('/')) return { text: t, ok: true };
    const m = t.match(/^\/(?:send|setinput|sys|gen|genraw|echo)\s+([\s\S]+)$/i);
    if (m && !/\|\s*\//.test(m[1])) return { text: m[1].trim().replace(/^"([\s\S]*)"$/, '$1'), ok: true };
    return { text: t, ok: false }; // 여러 명령이 이어진 스크립트는 그대로 돌릴 수 없다
  }

  // ───────── 본편 QR 줄 가로채기
  // 드림랜드 QR 버튼(.qr--button)에는 id가 없어서, 버튼에 적힌 이름과 툴팁으로 어느 QR인지 찾는다.
  // 골라 둔 QR이면 드림랜드가 받기 전에(캡처 단계) 눌림을 가져와 곁방에서 돌린다 — 본편 채팅에는 아무것도 보내지 않는다.
  let pressAt = 0, pressTouch = false;
  function divertHit(btn) {
    if (!opt.divertOn || !btn || btn.closest('.th-btns, .dla-ov')) return null;
    const c = cur();
    if (!c.chat) return null;
    const label = [...btn.childNodes].filter((n) => !(n.nodeType === 1 && n.classList.contains('qr-pin'))).map((n) => n.textContent).join('');
    const title = btn.getAttribute('title') || '';
    for (const set of qrRaw(c.chat, false)) {
      for (const i of set.items || []) {
        if (i.hidden || !i.text || !opt.divert[i.id]) continue;
        if (String(i.label == null ? '' : i.label) === label && (i.title || String(i.text).slice(0, 200)) === title) return { item: i, set };
      }
    }
    return null;
  }
  const onPressDown = (e) => { pressAt = Date.now(); pressTouch = e.pointerType === 'touch'; };
  function onQrClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('.qr--button') : null;
    if (!btn) return;
    if (pressTouch && Date.now() - pressAt >= 480) return; // 길게 눌러 메뉴를 연 손가락은 건드리지 않는다
    const hit = divertHit(btn);
    if (!hit) return;
    e.preventDefault(); e.stopPropagation();
    const q = qrText(hit.item);
    let text = q.text;
    let typed = '';
    try { typed = (api.chat.getInput && api.chat.getInput()) || ''; } catch (err) { typed = ''; }
    if (q.ok && hit.set.inject && typed.trim()) { // 세트의 “입력한 글과 합치기”를 따라간다
      text = hit.set.before ? `${text} ${typed}` : `${typed} ${text}`;
      try { api.chat.setInput(''); } catch (err) { /* 무시 */ }
    }
    const label = hit.item.label || cut(text, 20);
    if (!q.ok) {
      draft = text; open('run');
      return toast('스크립트형 QR이라 곁방 입력칸에 넣었어요. 요청 문장만 남기고 돌려 주세요.');
    }
    if (job) return toast('곁방이 다른 요청을 돌리는 중이에요. 끝난 뒤에 다시 눌러 주세요.', 'err');
    if (opt.divertShow) open('run'); else toast(`곁방에서 “${label}” 돌리는 중… 본편에는 남지 않아요.`);
    run(text, label);
  }
  document.addEventListener('pointerdown', onPressDown, true);
  document.addEventListener('click', onQrClick, true);

  // ───────── 이미 본편에 남은 QR·OOC를 곁방으로 옮기기 (메시지 메뉴)
  // 답변과 바로 앞의 내 요청을 한 묶음으로 보관함에 넣고, 본편에서는 드림랜드의 /cut 으로 지운다.
  async function moveOut(m) {
    await ready;
    const now = api.chat.current();
    const chat = now && now.chat, msgs = (now && now.msgs) || [];
    const at = msgs.indexOf(m);
    if (!chat || at < 0) return toast('메시지를 찾지 못했어요.', 'err');
    if (now.busy) return toast('답변을 받는 중에는 옮길 수 없어요.', 'err');
    let ask = null, ans = null;
    if (m.role === 'user') { ask = m; if (msgs[at + 1] && msgs[at + 1].role !== 'user') ans = msgs[at + 1]; }
    else { ans = m; if (msgs[at - 1] && msgs[at - 1].role === 'user') ask = msgs[at - 1]; }
    if (!ans) return toast('옮길 답변이 없어요. 답변이 달린 메시지에서 눌러 주세요.', 'err');
    const gone = [ask, ans].filter(Boolean);
    const req = ask ? textOf(ask).trim() : '';
    const line = ask ? `이 답변과 바로 앞의 요청 “${cut(req, 40)}”을` : '이 답변을';
    if (!window.confirm(`${line} 곁방 보관함으로 옮기고 본편에서 지울까요?\n\n본편에서 지운 메시지는 되돌릴 수 없어요.`)) return;
    const c = cur();
    let label = '';
    if (req) { // 어느 QR로 보낸 글인지 알 수 있으면 그 이름을 붙인다
      const ctx = { user: (c.persona && c.persona.name) || 'User', char: (c.char && c.char.name) || '', chat, vars: chat.vars || {} };
      for (const set of qrRaw(chat, true)) for (const i of set.items || []) {
        if (label || !i.text || !i.label) continue;
        const q = qrText(i);
        if (q.ok && (q.text === req || macro(q.text, ctx).trim() === req)) label = i.label;
      }
    }
    const vers = (ans.swipes || []).filter((x) => x && String(x.text || '').trim()).map((x) => {
      const v = { text: x.text, at: x.ts || ans.ts || Date.now(), model: x.model || '' };
      if (x.tr) { v.tr = x.tr; v.showTr = !!x.showTr; }
      return v;
    });
    if (!vers.length) return toast('빈 답변이라 옮기지 않았어요.', 'err');
    const shown = (ans.swipes || [])[ans.sw];
    const it = {
      id: uid(), chatId: chat.id, chatName: chatName(chat), charName: ans.name || (c.char && c.char.name) || '',
      label, req: req || '(본편에서 옮긴 답변)', preset: '본편에서 옮김', vers, cur: Math.max(0, vers.findIndex((v) => shown && v.text === shown.text)), fav: false, at: Date.now(),
    };
    items.unshift(it);
    await saveItems(); // 먼저 보관하고, 그다음에 지운다
    const idx = gone.map((x) => msgs.indexOf(x)).filter((i) => i >= 0);
    let typed = '';
    try { typed = api.chat.getInput() || ''; } catch (e) { typed = ''; }
    try { await api.chat.send(`/cut ${idx.join(' ')}`); } catch (e) { console.error('[곁방]', e); }
    try { if (typed) api.chat.setInput(typed); } catch (e) { /* 무시 */ }
    const left = api.chat.current().msgs || [];
    const id = it.id;
    const see = el('button.dla-toastbtn', { type: 'button', onclick: () => { viewing = id; open('box'); } }, '보기');
    if (gone.some((x) => left.includes(x))) toast(el('span', {}, '보관함에는 넣었지만 본편에서 지우지 못했어요. 메시지 메뉴에서 직접 지워 주세요. ', see), 'err');
    else toast(el('span', {}, `곁방으로 옮겼어요${gone.length > 1 ? ' (요청 + 답변)' : ''}. `, see), 'ok');
    paint();
  }

  // ───────── 화면
  function open(next) {
    if (next) tab = next;
    if (!ov) {
      bodyEl = el('div.dla-body');
      ov = el('div.dla-ov', { onclick: (e) => { if (e.target === ov) close(); } }, el('div.dla-win', {}, bodyEl));
      document.body.append(ov);
    }
    applyLook();
    ov.hidden = false;
    ready.then(paint);
  }
  function lookMode() {
    let mode = opt.look;
    if (mode !== 'paper' && mode !== 'night') { // 자동: 드림랜드에 실제로 칠해진 배경의 명암을 본다
      const rgb = (v) => { const m = String(v || '').match(/[\d.]+/g); return m && m.length >= 3 ? m.map(Number) : null; };
      let bg = null;
      const first = document.body.firstElementChild;
      for (const n of [document.querySelector('.msgs'), document.querySelector('main'), first && first !== ov ? first : null, document.body, document.documentElement]) {
        if (!n) continue;
        const c = rgb(getComputedStyle(n).backgroundColor);
        if (c && (c.length < 4 || c[3] > 0.5)) { bg = c; break; }
      }
      const dark = bg ? (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255 < 0.45 : matchMedia('(prefers-color-scheme: dark)').matches;
      mode = dark ? 'night' : 'paper';
    }
    return mode;
  }
  function applyLook() {
    if (!ov) return;
    ov.dataset.look = lookMode();
    ov.style.setProperty('--dla-font', getComputedStyle(document.body).fontFamily || 'sans-serif'); // 입력칸은 드림랜드 글꼴 그대로
  }
  function close() { if (ov) ov.hidden = true; }
  const onKey = (e) => { if (e.key === 'Escape' && ov && !ov.hidden) close(); };
  window.addEventListener('keydown', onKey);

  function paint() {
    if (!ov || ov.hidden || !bodyEl) return;
    const keep = bodyEl.querySelector('.dla-scroll');
    const top = keep ? keep.scrollTop : 0;
    const tabBtn = (id, label) => el('button.dla-tab' + (tab === id ? '.on' : ''), { type: 'button', onclick: () => { tab = id; if (id !== 'run') viewing = tab === 'box' ? viewing : null; paint(); } }, label);
    const head = el('div.dla-head', {},
      el('strong.dla-title', {}, '곁방', el('small', {}, 'ASIDE')),
      el('div.dla-tabs', {}, tabBtn('run', '돌리기'), tabBtn('box', `보관함 ${items.length || ''}`), tabBtn('opt', '설정')),
      el('button.dla-x', { type: 'button', title: '닫기', 'aria-label': '닫기', onclick: close }, '✕'));
    const scroll = el('div.dla-scroll', {}, failBox(), tab === 'run' ? viewRun() : tab === 'box' ? viewBox() : viewOpt());
    bodyEl.replaceChildren(head, scroll);
    scroll.scrollTop = top;
  }

  function viewRun() {
    const c = cur();
    if (!c.chat) return el('p.dla-empty', {}, '채팅방을 연 뒤에 곁방을 열어 주세요. 보관함은 지금도 볼 수 있어요.');
    const preset = presetFor(c.chat);
    const sel = el('select.dla-in', { onchange: () => { opt.presetByChat[c.chat.id] = sel.value; saveOpt(); } },
      (S.presets || []).map((p) => { const o = el('option', { value: p.id }, p.name); o.selected = p.id === preset.id; return o; }));
    const base = chatConn(c.chat);
    const picked = (opt.connByChat || {})[c.chat.id];
    const connName = (x) => (x ? (x.name || x.model || '연결') + (x.name && x.model ? ` · ${x.model}` : '') : '없음');
    const csel = el('select.dla-in', { onchange: () => { opt.connByChat = opt.connByChat || {}; if (csel.value) opt.connByChat[c.chat.id] = csel.value; else delete opt.connByChat[c.chat.id]; saveOpt(); } },
      el('option', { value: '' }, `채팅방 연결 (${connName(base)})`),
      (S.conns || []).map((x) => { const o = el('option', { value: x.id }, connName(x)); o.selected = x.id === picked; return o; }));
    const num = el('input.dla-in.dla-num', { type: 'number', min: '0', placeholder: '전체', value: opt.n === '' ? '' : String(opt.n), onchange: () => { opt.n = num.value === '' ? '' : Math.max(0, parseInt(num.value, 10) || 0); saveOpt(); } });
    const ta = el('textarea.dla-in.dla-ta', { rows: '4', placeholder: 'OOC 요청을 적거나 위의 QR을 눌러요', oninput: () => { draft = ta.value; } });
    ta.value = draft;
    const go = (text, label) => run(text, label);
    const sets = qrSets(c.chat).map((s) => el('div.dla-set', {}, el('div.dla-setname', {}, s.name),
      el('div.dla-chips', {}, s.items.map((i) => el('button.dla-chip', {
        type: 'button', title: cut(i.text, 200), onclick: () => {
          const q = qrText(i);
          if (q.ok && opt.quick) return go(q.text, i.label || cut(q.text, 20));
          draft = ta.value = q.text;
          if (!q.ok) toast('스크립트형 QR이라 입력칸에 넣었어요. 요청 문장만 남기고 돌려 주세요.');
        },
      }, i.label || cut(i.text, 14))))));
    const it = items.find((x) => x.id === viewing && x.chatId === c.chat.id);
    const bar = job && !(it && job.itemId === it.id) // 보고 있는 결과의 작업이면 결과 쪽에 상태를 띄운다
      ? statusBar()
      : el('div.dla-row', {}, el('button.dla-btn.dla-main', { type: 'button', disabled: !!job, onclick: () => go(ta.value, '') }, '돌리기'));
    const lenNum = el('input.dla-in.dla-num.dla-lennum', { type: 'number', min: '256', step: '100', 'aria-label': '최대 토큰', value: String(opt.lenCustom || 3000), onchange: () => { opt.lenCustom = Math.max(256, parseInt(lenNum.value, 10) || 3000); saveOpt(); paint(); } });
    // 출력 언어: 누르면 켜지고, 켜진 걸 다시 누르면 꺼진다(지정 안 함)
    const LANGS = [['한국어', '한글'], ['English', '영어'], ['中文', '중국어'], ['日本語', '일본어']];
    const curLang = String(opt.lang || '').trim();
    const langRow = el('div.dla-row.dla-len', {},
      el('span.dla-lenlab', {}, '언어'),
      LANGS.map(([v, name]) => el('button.dla-chip' + (curLang === v ? '.on' : ''), { type: 'button', 'aria-pressed': String(curLang === v), onclick: () => { opt.lang = curLang === v ? '' : v; saveOpt(); paint(); } }, name)),
      el('span.dla-lentok', {}, curLang ? (LANGS.some(([v]) => v === curLang) ? '' : curLang) : '지정 안 함'));
    const lenRow = el('div.dla-row.dla-len', {},
      el('span.dla-lenlab', {}, '길이'),
      Object.entries(LENS).map(([k, v]) => el('button.dla-chip' + ((opt.len || 'mid') === k ? '.on' : ''), { type: 'button', 'aria-pressed': String((opt.len || 'mid') === k), onclick: () => { opt.len = k; saveOpt(); paint(); } }, v.name)),
      opt.len === 'custom' ? lenNum : null,
      el('span.dla-lentok', {}, `최대 ${maxOut().toLocaleString()} 토큰`));
    return [
      box('무엇으로 돌릴까',
        el('div.dla-row', {}, el('label.dla-lab', {}, '프리셋', sel), el('label.dla-lab.dla-narrow', {}, '대화 수', num)),
        el('label.dla-lab', {}, '연결', csel)),
      box('QR', sets.length ? sets : el('p.dla-hint', {}, '이 채팅에 켜진 QR이 없어요. 설정에서 “모든 QR 세트 보기”를 켤 수 있어요.')),
      box('요청', ta, langRow, lenRow, bar),
      it ? viewItem(it) : null,
    ];
  }

  // 제목 막대가 달린 작은 창 모양 상자
  function box(title, ...kids) {
    return el('section.dla-box', {}, el('div.dla-bar', {}, el('span', {}, title), el('span.dla-glyph', { 'aria-hidden': 'true' }, '✥')), el('div.dla-pad', {}, kids));
  }

  const jobText = () => (job.kind === 'tr' ? `번역 중…${job.step ? ` (${job.step})` : ''}` : `“${job.label}” ${job.think && !job.got ? '생각하는 중…' : job.cont ? '이어 쓰는 중…' : '쓰는 중…'}`) + (job.got ? ` ${job.got.toLocaleString()}자` : '');
  function failBox() {
    if (!fail) return null;
    const f = fail, c = cur();
    const info = `[곁방 ${manifest.version}] ${new Date(f.at).toLocaleString('ko-KR')}\n${f.kind === 'tr' ? '번역' : '돌리기'}: ${f.label}\n${f.msg}`;
    const b = (label, fn) => el('button.dla-btn', { type: 'button', onclick: fn }, label);
    return el('div.dla-fail', { role: 'alert' },
      el('strong', {}, `${f.kind === 'tr' ? '번역 실패' : '실패'} · ${f.label} · ${when(f.at)}`),
      el('pre', {}, f.msg),
      el('div.dla-row', {},
        b('오류 복사', async () => { try { await navigator.clipboard.writeText(info); toast('복사했어요.', 'ok'); } catch (e) { toast('복사하지 못했어요.', 'err'); } }),
        f.kind === 'gen' && !job && c.chat && c.chat.id === f.chatId ? b(f.ver != null ? '다시 이어쓰기' : '다시 돌리기', () => { const it = items.find((x) => x.id === f.itemId); if (f.ver != null && it) goOn(it, f.ver, f.dir); else run(f.req, f.name, it); }) : null,
        b('닫기', () => { setFail(null); paint(); })));
  }
  function statusBar() {
    return el('div.dla-row.dla-status', { role: 'status' }, el('span.dla-dot'), el('span.dla-spin', {}, jobText()), el('button.dla-btn', { type: 'button', onclick: () => job && job.ac.abort() }, '중단'));
  }

  function viewItem(it) {
    const mine = job && job.itemId === it.id;
    const ver = it.vers[it.cur] || it.vers[0];
    const text = ver.showTr && ver.tr ? ver.tr : ver.text;
    const b = (label, fn, cls) => el('button.dla-btn' + (cls || ''), { type: 'button', onclick: fn }, label);
    const nav = it.vers.length > 1 ? el('span.dla-nav', {},
      b('‹', () => { it.cur = (it.cur - 1 + it.vers.length) % it.vers.length; saveItems(); paint(); }),
      `${it.cur + 1}/${it.vers.length}`,
      b('›', () => { it.cur = (it.cur + 1) % it.vers.length; saveItems(); paint(); })) : null;
    return box(it.label || cut(it.req, 28),
      el('div.dla-meta', {}, el('span', {}, [it.charName || it.chatName, when(ver.at), it.preset, ver.model, `${ver.text.length.toLocaleString()}자${ver.added ? ` (이어 쓴 분량 ${ver.added.toLocaleString()}자)` : ''}`].filter(Boolean).join(' · '))),
      el('details.dla-req', {}, el('summary', {}, '요청 보기'), el('pre', {}, it.req)),
      ver.dir ? el('details.dla-req', {}, el('summary', {}, '이어쓰기 지침 보기'), el('pre', {}, ver.dir)) : null,
      renderText(text, it.html),
      ver.cut && !mine ? el('div.dla-cut', {}, el('span', {}, `여기서 끊겼어요 · ${ver.cut}`), contBox && contBox.ver === ver ? null : b('이어쓰기', () => askGoOn(it), '.dla-main')) : null,
      contForm(it, ver),
      mine ? statusBar() : null,
      el('div.dla-row.dla-acts', {},
        nav,
        ver.cut ? null : b('이어쓰기', () => askGoOn(it)),
        b('다시 돌리기', () => { if (cur().chat && cur().chat.id === it.chatId) run(it.req, it.label, it); else toast('이 결과를 만든 채팅방에서만 다시 돌릴 수 있어요.', 'err'); }),
        mine && job.kind === 'tr' ? el('button.dla-btn', { type: 'button', disabled: true }, '번역 중…') : b(ver.tr ? (ver.showTr ? '원문' : '번역') : ver.trPart ? '번역 이어하기' : '번역', () => translate(it)),
        ver.tr ? b('재번역', () => { if (job) return toast('다른 작업이 끝난 뒤에 해 주세요.', 'err'); delete ver.tr; delete ver.trPart; delete ver.trFrom; translate(it, true); }) : null,
        b(it.html ? '글로 보기' : 'HTML로 보기', () => { it.html = !it.html; saveItems(); paint(); }),
        b('복사', async () => { try { await navigator.clipboard.writeText(text); toast('복사했어요.', 'ok'); } catch (e) { toast('복사하지 못했어요.', 'err'); } }),
        b(it.fav ? '★' : '☆', () => { it.fav = !it.fav; saveItems(); paint(); }),
        b('이름', () => { const v = window.prompt('보관함에 보일 이름', it.label || ''); if (v != null) { it.label = v.trim(); saveItems(); paint(); } }),
        b('지우기', () => {
          const one = it.vers.length > 1;
          if (!window.confirm(one ? '지금 보는 버전만 지울까요?' : '이 결과를 지울까요?')) return;
          if (one) { it.vers.splice(it.cur, 1); it.cur = Math.max(0, it.cur - 1); } else { items = items.filter((x) => x !== it); viewing = null; }
          saveItems(); paint();
        })));
  }

  let boxAll = false, boxFav = false;
  function viewBox() {
    const c = cur();
    const it = items.find((x) => x.id === viewing);
    if (it) return [el('button.dla-btn', { type: 'button', onclick: () => { viewing = null; paint(); } }, '‹ 목록'), viewItem(it)];
    const chk = (label, on, fn) => el('label.dla-chk', {}, el('input', { type: 'checkbox', checked: on, onchange: fn }), label);
    const list = items.filter((x) => (boxAll || !c.chat || x.chatId === c.chat.id) && (!boxFav || x.fav));
    return [
      el('div.dla-row', {},
        c.chat ? chk('모든 채팅', boxAll, (e) => { boxAll = e.target.checked; paint(); }) : null,
        chk('즐겨찾기만', boxFav, (e) => { boxFav = e.target.checked; paint(); })),
      list.length ? el('div.dla-list', {}, list.map((x) => el('button.dla-card', { type: 'button', onclick: () => { viewing = x.id; paint(); } },
        el('div.dla-meta', {}, el('strong', {}, (x.fav ? '★ ' : '') + (x.label || cut(x.req, 40))), el('span', {}, ` · ${x.charName || x.chatName} · ${when(x.at)}`)),
        el('div.dla-peek', {}, cut((x.vers[x.cur] || x.vers[0]).text.replace(/<[^>]+>/g, ' '), 110)))))
        : el('p.dla-empty', {}, '아직 보관된 결과가 없어요.'),
    ];
  }

  function viewOpt() {
    const chk = (key, label, hint) => el('label.dla-chk.dla-block', {}, el('input', { type: 'checkbox', checked: opt[key], onchange: (e) => { opt[key] = e.target.checked; saveOpt(); } }), el('span', {}, label, hint ? el('small', {}, hint) : null));
    const mt = el('input.dla-in.dla-num', { type: 'number', min: '256', value: String(opt.maxTokens), onchange: () => { opt.maxTokens = Math.max(256, parseInt(mt.value, 10) || 4000); saveOpt(); } });
    const lang = el('input.dla-in', { type: 'text', list: 'dla-langs', placeholder: '지정 안 함', value: opt.lang || '', onchange: () => { opt.lang = lang.value.trim(); saveOpt(); } });
    const head = el('textarea.dla-in.dla-ta', { rows: '3', onchange: () => { opt.head = head.value; saveOpt(); } });
    head.value = opt.head;
    const look = el('select.dla-in', { onchange: () => { opt.look = look.value; saveOpt(); applyLook(); } },
      [['auto', '자동 (드림랜드 밝기에 맞춤)'], ['paper', '모눈종이'], ['night', '밤']].map(([v, t]) => { const o = el('option', { value: v }, t); o.selected = (opt.look || 'auto') === v; return o; }));
    const marks = qrSets(cur().chat, true).map((s) => el('div.dla-set', {}, el('div.dla-setname', {}, s.name),
      el('div.dla-chips', {}, s.items.map((i) => el('button.dla-chip' + (opt.divert[i.id] ? '.on' : ''), {
        type: 'button', 'aria-pressed': opt.divert[i.id] ? 'true' : 'false', title: cut(i.text, 200), onclick: () => {
          if (opt.divert[i.id]) delete opt.divert[i.id]; else opt.divert[i.id] = true;
          saveOpt(); paint();
        },
      }, (qrText(i).ok ? '' : '⚠ ') + (i.label || cut(i.text, 14)))))));
    return [
      box('QR',
        chk('quick', 'QR을 누르면 바로 돌리기', '끄면 입력칸에만 넣어요.'),
        chk('allSets', '모든 QR 세트 보기', '이 채팅에 켜지지 않은 세트도 보여요.')),
      box('본편 QR 가로채기',
        chk('divertOn', '고른 QR은 본편에서 눌러도 곁방으로', '채팅에 보내지 않고 곁방에서 돌려 보관함에 넣어요. 본편 기록에는 남지 않아요.'),
        chk('divertShow', '돌릴 때 곁방 창 열기', '끄면 알림만 띄우고 뒤에서 돌려요.'),
        el('p.dla-hint', {}, '곁방으로 돌릴 QR을 눌러 골라 주세요. 고르지 않은 QR은 평소처럼 본편에 보내요.'),
        marks.length ? marks : el('p.dla-hint', {}, 'QR 세트가 없어요.'),
        el('p.dla-hint', {}, '⚠ 표시는 명령이 여러 개 이어진 스크립트형이라 바로 돌리지 못하고 곁방 입력칸에 넣어요. 이름과 툴팁이 똑같은 QR이 둘이면 함께 걸릴 수 있어요.')),
      box('프롬프트',
        chk('lore', '로어북 넣기', '항상 켜진 항목과 키워드가 걸린 항목만 넣어요.'),
        chk('after', '프리셋의 히스토리 뒤 블록 넣기', '후반 지시문 때문에 본편처럼 이어 쓰면 꺼 보세요.'),
        el('label.dla-lab', {}, '요청 앞머리', head)),
      box('출력',
        el('label.dla-lab', {}, '출력 언어', lang, el('datalist', { id: 'dla-langs' }, ['한국어', 'English', '日本語', '中文'].map((v) => el('option', { value: v })))),
        el('p.dla-hint', {}, '돌리기 탭의 언어 버튼과 같은 값이에요. 버튼에 없는 언어는 여기에 직접 적으면 돼요. 비워 두면 언어를 따로 지시하지 않아요.'),
        el('label.dla-lab', {}, '길이 “보통”의 최대 토큰', mt),
        el('p.dla-hint', {}, '짧게는 2,000, 길게는 8,000 토큰이고 분량 지시문이 함께 들어가요. 추론 모델은 생각에도 토큰을 쓰니, 글이 끊기면 “직접”으로 더 크게 잡아 주세요.')),
      box('모양', el('label.dla-lab', {}, '색', look)),
      box('알아둘 것',
        el('p.dla-hint', {}, '번역은 드림랜드 번역 설정(언어·지시문·번역용 연결)을 그대로 써요. 프리셋의 조건부 블록은 넣지 못하고, 온도 말고 다른 샘플링 값은 지금 켜진 프리셋 값을 따라요.'),
        el('div.dla-row', {},
          el('button.dla-btn', { type: 'button', onclick: () => {
            const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(items, null, 2)], { type: 'application/json' })), download: 'dl-aside-backup.json' });
            a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
          } }, '보관함 내보내기'),
          el('span.dla-hint', {}, `v${manifest.version}`))),
    ];
  }

  // ───────── 드림랜드에 등록
  api.style(`
.dla-ov{position:fixed;inset:0;z-index:9000;background:rgba(10,16,40,.45);display:flex;align-items:stretch;justify-content:center}
.dla-ov[hidden]{display:none}
.dla-ov,.dla-panel{--dla-mono:ui-monospace,'SF Mono',Menlo,Consolas,monospace;--dla-bg:#f4ecd9;--dla-card:#faf5e6;--dla-ink:#1f4fbf;--dla-fg:#1b2a5c;--dla-grid:rgba(31,79,191,.15);--dla-soft:rgba(31,79,191,.08);--dla-on:#f4ecd9}
.dla-ov[data-look=night],.dla-panel[data-look=night]{--dla-bg:#131a2e;--dla-card:#19223b;--dla-ink:#8fb0ff;--dla-fg:#ece7d8;--dla-grid:rgba(143,176,255,.09);--dla-soft:rgba(143,176,255,.1);--dla-on:#131a2e}
.dla-win{width:100%;display:flex;flex-direction:column;min-height:0;opacity:1;color:var(--dla-fg);background-color:var(--dla-bg);background-image:linear-gradient(var(--dla-grid) 1px,transparent 1px),linear-gradient(90deg,var(--dla-grid) 1px,transparent 1px);background-size:20px 20px}
.dla-win *{box-sizing:border-box}
.dla-body{display:flex;flex-direction:column;min-height:0;flex:1}
.dla-head{display:flex;align-items:center;gap:10px;padding:10px 12px;padding-top:max(10px,env(safe-area-inset-top));background:var(--dla-card);border-bottom:1px solid var(--dla-ink)}
.dla-title{font-size:15px;line-height:1;color:var(--dla-ink);border:1px solid var(--dla-ink);padding:7px 9px;display:flex;flex-direction:column;gap:3px;letter-spacing:.02em}
.dla-title small{font:600 8px var(--dla-mono);letter-spacing:.22em}
.dla-tabs{display:flex;gap:6px;flex:1;justify-content:center;min-width:0}
.dla-tab,.dla-btn,.dla-chip,.dla-x,.dla-card{font:inherit;color:var(--dla-ink);opacity:1;background:var(--dla-card);border:1px solid var(--dla-ink);cursor:pointer;-webkit-tap-highlight-color:transparent}
.dla-tab{padding:7px 13px;font-size:13px;border-radius:999px;white-space:nowrap}
.dla-tab.on{background:var(--dla-ink);color:var(--dla-on);font-weight:600}
.dla-x{width:34px;height:34px;border-radius:50%;flex:none;font-size:13px}
.dla-scroll{flex:1;overflow:auto;padding:14px 12px;display:flex;flex-direction:column;gap:14px;padding-bottom:max(14px,env(safe-area-inset-bottom));-webkit-overflow-scrolling:touch}
.dla-box{background:var(--dla-card);border:1px solid var(--dla-ink);box-shadow:3px 3px 0 var(--dla-soft)}
.dla-bar{display:flex;justify-content:space-between;align-items:center;gap:8px;background:var(--dla-ink);color:var(--dla-on);font:600 11px var(--dla-mono);letter-spacing:.14em;padding:5px 9px}
.dla-bar span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dla-glyph{font-size:10px;letter-spacing:0}
.dla-pad{padding:12px;display:flex;flex-direction:column;gap:10px}
.dla-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dla-lab{display:flex;flex-direction:column;gap:5px;font:600 11px var(--dla-mono);letter-spacing:.08em;color:var(--dla-ink);flex:1;min-width:0}
.dla-narrow{flex:0 0 84px}
.dla-lenlab{font:600 11px var(--dla-mono);letter-spacing:.08em;color:var(--dla-ink)}
.dla-in.dla-lennum{width:92px;flex:none;padding:5px 8px;font-size:14px}
.dla-lentok{font:11px var(--dla-mono);color:var(--dla-fg);opacity:.65;margin-left:auto}
.dla-in{font:inherit;font-family:var(--dla-font,inherit);font-size:15px;font-weight:400;letter-spacing:0;color:var(--dla-fg);opacity:1;background:var(--dla-bg);border:1px solid var(--dla-ink);border-radius:0;padding:8px 9px;width:100%;min-width:0;outline:none}
.dla-in:focus{box-shadow:inset 0 0 0 1px var(--dla-ink)}
.dla-in option{color:#1b2a5c;background:#faf5e6}
.dla-in::placeholder{color:var(--dla-fg);opacity:.45}
.dla-ta{resize:vertical;line-height:1.6}
.dla-set+.dla-set{border-top:1px dashed var(--dla-ink);padding-top:10px}
.dla-setname{font:600 10px var(--dla-mono);letter-spacing:.12em;color:var(--dla-ink);opacity:.75;margin-bottom:6px}
.dla-chips{display:flex;gap:6px;flex-wrap:wrap}
.dla-chip{padding:6px 12px;font-size:13px;border-radius:999px}
.dla-chip:active,.dla-btn:active,.dla-card:active{background:var(--dla-soft)}
.dla-chip.on{background:var(--dla-ink);color:var(--dla-on);font-weight:600}
.dla-toastbtn{font:inherit;font-weight:600;margin-left:6px;padding:2px 10px;border:1px solid currentColor;border-radius:999px;background:transparent;color:inherit;cursor:pointer}
.dla-btn{padding:6px 12px;font-size:12.5px;border-radius:999px}
.dla-btn[disabled]{opacity:.45;cursor:default}
.dla-main{background:var(--dla-ink);color:var(--dla-on);font-weight:600;font-size:14px;padding:9px 26px;letter-spacing:.06em}
.dla-main:active{background:var(--dla-ink);opacity:.85}
.dla-spin{font-size:13px;flex:1;color:var(--dla-ink)}
.dla-status{border:1px dashed var(--dla-ink);background:var(--dla-soft);padding:8px 10px}
.dla-cut{display:flex;flex-wrap:wrap;align-items:center;gap:8px;border-top:1px dashed var(--dla-ink);margin-top:10px;padding-top:10px;font-size:13px;color:var(--dla-fg)}
.dla-cont{margin-top:10px}
.dla-cont .dla-ta{width:100%;box-sizing:border-box;margin-bottom:8px}
.dla-cut span{flex:1;min-width:12em}
.dla-fail{border:1px solid #c0392b;background:var(--dla-card);color:var(--dla-fg);padding:10px;margin-bottom:10px;font-size:13px}
.dla-fail pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0;font:inherit;user-select:text;-webkit-user-select:text}
.dla-dot{width:8px;height:8px;background:var(--dla-ink);animation:dla-pulse 1s steps(2) infinite}
@keyframes dla-pulse{50%{opacity:.15}}
.dla-meta{font-size:13px;text-align:left;color:var(--dla-fg)}
.dla-meta strong{color:var(--dla-ink)}
.dla-meta span{font:11px var(--dla-mono);opacity:.7}
.dla-req summary{font:600 10px var(--dla-mono);letter-spacing:.1em;color:var(--dla-ink);cursor:pointer}
.dla-req pre{white-space:pre-wrap;font:inherit;font-size:13px;background:var(--dla-bg);border:1px dashed var(--dla-ink);padding:8px;margin:6px 0 0;color:var(--dla-fg)}
.dla-out{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--dla-ink);border-bottom:1px solid var(--dla-ink);padding:12px 0}
.dla-prose{line-height:1.75;overflow-wrap:anywhere;color:var(--dla-fg)}
.dla-prose img{max-width:100%}
.dla-out{min-width:0}
.dla-prose{min-width:0;max-width:100%}
.dla-prose pre{max-width:100%;box-sizing:border-box;overflow-x:auto}
.dla-prose pre,.dla-prose pre code{white-space:pre-wrap!important;overflow-wrap:anywhere}
.dla-frame{width:100%;height:320px;border:1px solid var(--dla-ink);background:#fff}
.dla-nav{display:inline-flex;align-items:center;gap:4px;font:11px var(--dla-mono);color:var(--dla-ink)}
.dla-list{display:flex;flex-direction:column;gap:10px}
.dla-card{padding:10px 12px;text-align:left;display:block;width:100%;border-radius:0;box-shadow:3px 3px 0 var(--dla-soft)}
.dla-peek{font-size:13px;opacity:.75;margin-top:5px;text-align:left;color:var(--dla-fg);line-height:1.5}
.dla-chk{display:inline-flex;gap:7px;align-items:center;font-size:13px;color:var(--dla-fg)}
.dla-chk input{accent-color:var(--dla-ink);width:16px;height:16px;flex:none}
.dla-block{display:flex;align-items:flex-start}
.dla-block small{display:block;opacity:.65;font-size:12px;margin-top:2px}
.dla-hint,.dla-empty{font-size:12px;opacity:.7;margin:0;line-height:1.6;color:var(--dla-fg)}
.dla-empty{padding:28px 12px;text-align:center;font-size:13px;background:var(--dla-card);border:1px dashed var(--dla-ink)}
.dla-panel{display:flex;flex-direction:column;gap:6px;padding:8px}
@media (min-width:900px){.dla-ov{align-items:center}.dla-win{width:min(760px,92vw);height:min(86vh,900px);border:1px solid var(--dla-ink);box-shadow:8px 8px 0 rgba(10,16,40,.35);overflow:hidden}}
`);

  api.command('aside', { help: '곁방 열기. 뒤에 요청을 적으면 바로 돌려요. 예: /aside 지금 속마음 알려줘', run: (arg) => { open('run'); if (arg && String(arg).trim()) run(arg, ''); } });
  try { api.messageAction({ id: 'dl-aside-move', label: '곁방으로 빼기', icon: 'panel', run: (m) => moveOut(m) }); } catch (e) { console.warn('[곁방] 메시지 메뉴 등록 실패', e); }
  try { api.composerAction({ id: 'dl-aside-open', label: '곁방', icon: 'panel', run: () => open('run') }); } catch (e) { console.warn('[곁방] 입력창 버튼 등록 실패', e); }
  try {
    api.panel({
      title: '곁방', icon: 'panel',
      render: (chat) => {
        const root = el('div.dla-panel', {}, el('button.dla-btn.dla-main', { type: 'button', onclick: () => open('run') }, '곁방 열기'));
        ready.then(() => {
          root.dataset.look = lookMode();
          for (const x of items.filter((i) => chat && i.chatId === chat.id).slice(0, 8)) {
            root.append(el('button.dla-card', { type: 'button', onclick: () => { viewing = x.id; open('box'); } }, el('div.dla-meta', {}, el('strong', {}, (x.fav ? '★ ' : '') + (x.label || cut(x.req, 30))), el('span', {}, ` · ${when(x.at)}`))));
          }
        });
        return root;
      },
    });
  } catch (e) { console.warn('[곁방] 패널 등록 실패', e); }
  try { api.on('chat:open', () => { viewing = tab === 'run' ? null : viewing; paint(); }); } catch (e) { /* 무시 */ }

  return () => {
    window.removeEventListener('message', onMsg);
    window.removeEventListener('keydown', onKey);
    document.removeEventListener('pointerdown', onPressDown, true);
    document.removeEventListener('click', onQrClick, true);
    if (job) job.ac.abort();
    if (ov) ov.remove();
    ov = bodyEl = null;
    frames.clear();
  };
}
