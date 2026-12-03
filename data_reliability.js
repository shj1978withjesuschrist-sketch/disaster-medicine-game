/* Shared data adapter. Learner records stay in private storage and authenticated APIs. */
(function (root) {
  'use strict';
  const arr = v => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch (_) { return []; } };
  // Historical rename verified in commit d8f74953: EMERGO to SURGE.
  const modeName = v => v === 'emergo_chain' ? 'surge_chain' : v;
  const flag = v => v === true || v === 1 || v === '1';
  const identity = s => s.local_id || s.session_id || JSON.stringify([s.game || 'unknown', s.nickname || '', s.started_at || '']);
  const fingerprint = s => s.nickname && s.started_at ? JSON.stringify([s.nickname, s.started_at.replace(' ', 'T').replace(/\.000Z$/, 'Z')]) : null;
  function language(s) {
    if (['kr', 'en'].includes(s.game)) return s.game;
    const d = String(s.device_info || '');
    const m = d.match(/(?:^|\|)(kr|en)(?:\||$)/i);
    return m ? m[1].toLowerCase() : 'unknown';
  }
  function normalize(s, source) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('Invalid session');
    return { ...s, nickname: String(s.nickname || ''), game: language(s),
      sources: [...new Set([...arr(s.sources), source].filter(Boolean))],
      modes_completed: arr(s.modes_completed).map(modeName), device: s.device || String(s.device_info || '').split('|').pop() || 'unknown',
      modes: arr(s.modes).map(m => ({ ...m, original_mode: m.original_mode || m.mode, mode: modeName(m.mode), correct: m.correct ?? m.correct_answers ?? 0, total: m.total ?? m.total_questions ?? 0, time_sec: m.time_sec ?? m.time_spent_sec ?? 0, at: m.at || m.completed_at || '' })),
      answers: arr(s.answers).map(a => ({ ...a, original_mode: a.original_mode || a.mode, mode: modeName(a.mode), selected: a.selected ?? a.selected_answer ?? '', correct: flag(a.correct ?? a.is_correct), time_sec: a.time_sec ?? a.time_taken_sec ?? 0, at: a.at || a.answered_at || '' })) };
  }
  // Keep repeated attempts within a source; merge overlapping copies by maximum multiplicity.
  function mergeEvents(a, b, kind) {
    const key = e => kind === 'answers' ? JSON.stringify([e.mode, String(e.question_id), String(e.selected), e.correct, e.time_sec]) : JSON.stringify([e.mode, e.score, e.correct, e.total, e.time_sec]);
    const result = a.slice(), counts = new Map(), seen = new Map();
    a.forEach(e => counts.set(key(e), (counts.get(key(e)) || 0) + 1));
    b.forEach(e => { const k = key(e), n = (seen.get(k) || 0) + 1; seen.set(k, n); if (n > (counts.get(k) || 0)) result.push(e); });
    return result;
  }
  function merge(records) {
    const out = [], ids = new Map(), prints = new Map();
    records.forEach(input => {
      const s = normalize(input), id = identity(s), fp = fingerprint(s);
      let prev = ids.get(id);
      if (!prev && fp) {
        const candidate = prints.get(fp);
        if (candidate && !(candidate.game !== 'unknown' && s.game !== 'unknown' && candidate.game !== s.game)) prev = candidate;
      }
      if (!prev) { out.push(s); ids.set(id, s); if (fp) prints.set(fp, s); return; }
      for (const k of ['modes', 'answers']) prev[k] = mergeEvents(prev[k], s[k], k);
      prev.sources = [...new Set([...prev.sources, ...s.sources])];
      prev.modes_completed = [...new Set([...prev.modes_completed, ...s.modes_completed])];
      for (const k of ['total_score', 'max_level', 'max_streak']) prev[k] = Math.max(Number(prev[k]) || 0, Number(s[k]) || 0);
      for (const k of ['session_id', 'local_id', 'nickname', 'started_at', 'ended_at']) if (!prev[k] && s[k]) prev[k] = s[k];
      if (prev.game === 'unknown') prev.game = s.game;
      ids.set(id, prev);
    });
    return out.sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')));
  }
  function fromResearch(payload, source = 'server') {
    const d = payload.data || payload;
    if (!Array.isArray(d.sessions)) throw new Error('Unrecognized session export');
    return d.sessions.map(s => normalize({ ...s,
      modes: d.mode_results ? d.mode_results.filter(m => m.session_id === s.session_id) : s.modes,
      answers: d.question_responses ? d.question_responses.filter(a => a.session_id === s.session_id) : s.answers }, source));
  }
  function fromFirebase(d) {
    const out = [];
    for (const game of ['kr', 'en']) {
      const live = (d.live || {})[game] || {};
      const ids = new Set([...Object.keys(live.students || {}), ...Object.keys(live.answers || {}), ...Object.keys(live.mode_results || {})]);
      ids.forEach(id => { const s = (live.students || {})[id] || {};
        out.push(normalize({ ...s, session_id: id, game, total_score: s.score, max_level: s.level, max_streak: s.streak,
          modes: Object.values((live.mode_results || {})[id] || {}), answers: Object.values((live.answers || {})[id] || {}),
          orphaned: !live.students || !live.students[id] }, 'firebase-backup')); });
    }
    return out;
  }
  async function request(url, options = {}, attempts = 1) {
    for (let i = 0; i < attempts; i++) {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
      try {
        const res = await fetch(url, { ...options, signal: controller.signal, cache: 'no-store' });
        if (!res.ok) { const e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
        return await res.json();
      } catch (e) {
        if (i + 1 === attempts || (e.status && e.status < 500 && e.status !== 408)) throw e;
        await new Promise(resolve => setTimeout(resolve, 1000 * (i + 1)));
      } finally { clearTimeout(timer); }
    }
  }
  async function login(api, password) {
    const data = await request(api + '/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) }, 3);
    if (!data || !data.token) throw new Error('Invalid server response');
    return data;
  }
  function errorMessage(e, lang) {
    if (e.status === 401) return lang === 'kr' ? '비밀번호가 일치하지 않거나 인증이 만료되었습니다.' : 'Incorrect password or expired authentication.';
    if (e.status === 429) return lang === 'kr' ? '요청이 많습니다. 잠시 후 다시 시도해 주세요.' : 'Too many requests. Please try again later.';
    return lang === 'kr' ? '데이터 서버 연결에 실패했습니다. 비밀번호 오류로 확인된 것은 아닙니다. 다시 시도해 주세요.' : 'The data server could not be reached. This does not establish that the password is wrong. Please retry.';
  }
  function download(name, data, type = 'application/json') {
    const url = URL.createObjectURL(new Blob([data], { type })), a = document.createElement('a');
    a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function warning(message) {
    let el = document.getElementById('data-save-warning');
    if (!el) { el = document.createElement('div'); el.id = 'data-save-warning'; el.setAttribute('role', 'status'); el.style.cssText = 'position:fixed;bottom:12px;left:12px;max-width:70vw;background:#422006;color:#fde68a;padding:10px;border-radius:8px;z-index:99998;font:13px system-ui'; document.body.appendChild(el); }
    el.textContent = message;
  }
  function createStore(game) {
    const key = 'disaster_med_sessions_v2_' + game;
    const read = () => { try { return arr(localStorage.getItem(key)); } catch (_) { return []; } };
    return { _key: key, _sessions: null, _currentSession: null,
      _init() { if (!this._sessions) this._sessions = read(); },
      getSessions() { this._init(); return this._sessions; },
      saveSession(s) { this._init(); const records = new Map(read().map(x => [identity(x), x])); this._sessions.forEach(x => records.set(identity(x), x)); records.set(identity(s), s); this._sessions = [...records.values()];
        try { localStorage.setItem(key, JSON.stringify(this._sessions)); } catch (_) { warning(game === 'kr' ? '브라우저 저장 공간이 부족합니다. 관리자에서 JSON 백업을 내려받아 주세요.' : 'Browser storage is unavailable or full. Export a JSON backup from Admin.'); } },
      getCurrentSession() { return this._currentSession; },
      updateCurrentSession(data) { if (!this._currentSession) this._currentSession = { local_id: 'LOCAL-' + (root.crypto?.randomUUID?.() || Date.now() + '-' + Math.random().toString(36).slice(2)), game, nickname: '', started_at: new Date().toISOString(), modes: [], answers: [], device: 'unknown' }; Object.assign(this._currentSession, data); this.saveSession(this._currentSession); },
      addAnswer(a) { if (this._currentSession) { this._currentSession.answers.push(a); this.saveSession(this._currentSession); } },
      addModeResult(m) { if (this._currentSession) { this._currentSession.modes.push(m); this.saveSession(this._currentSession); } },
      finishSession(summary) { if (this._currentSession) this.updateCurrentSession({ ...summary, ended_at: new Date().toISOString() }); }
    };
  }
  function createAdmin(api, store, lang) {
    const state = { remote: [], imports: [], rawImports: [], status: '', loading: false, loaded: false, game: 'all', source: 'all', from: '', to: '', search: '' };
    const t = (kr, en) => lang === 'kr' ? kr : en;
    function all() {
      let legacy = [], other = [];
      try { legacy = arr(localStorage.getItem('disaster_med_sessions')); other = arr(localStorage.getItem('disaster_med_sessions_v2_' + (lang === 'kr' ? 'en' : 'kr'))); } catch (_) { /* memory still available */ }
      return merge([...state.remote, ...state.imports, ...legacy.map(s => normalize(s, 'browser-legacy')), ...other.map(s => normalize(s, 'browser')), ...store.getSessions().map(s => normalize(s, 'browser')), ...(root.__SEED_SESSIONS || []).map(s => normalize({ ...s, game: 'kr' }, 'archive'))]);
    }
    const records = () => all().filter(s => (state.game === 'all' || s.game === state.game) && (state.source === 'all' || s.sources.includes(state.source)) && (!state.from || String(s.started_at || '').slice(0, 10) >= state.from) && (!state.to || (s.started_at && String(s.started_at).slice(0, 10) <= state.to)) && (!state.search || (s.nickname + ' ' + (s.session_id || '')).toLowerCase().includes(state.search.toLowerCase())));
    async function refresh(render) {
      if (state.loading) return;
      state.loading = true; state.status = t('서버 기록 불러오는 중…', 'Loading server records…'); render();
      try { const data = await request(api + '/api/admin/research/export', { headers: { Authorization: 'Bearer ' + root.__adminToken } }, 2); state.remote = fromResearch(data); state.loaded = true; state.status = t('서버 조회 완료', 'Server loaded') + ' · ' + new Date().toLocaleString(); }
      catch (e) { state.status = errorMessage(e, lang) + ' ' + t('현재 화면은 확보된 자료만 표시합니다.', 'Showing available records only.'); }
      finally { state.loading = false; render(); }
    }
    function mount(container, render) {
      const panel = document.createElement('section'); panel.style.cssText = 'padding:14px;margin:12px 0;background:#16213e;color:#e0e0ff;border:1px solid #475569;border-radius:10px;font:14px system-ui;';
      const line = document.createElement('p'); line.setAttribute('role', 'status');
      line.textContent = (state.status || t('서버 조회 대기', 'Waiting to load server records')) + ' · ' + t('표시 세션', 'Visible sessions') + ': ' + records().length + ' / ' + all().length;
      panel.appendChild(line);
      const note = document.createElement('p'); note.textContent = t('과거 자료·테스트·미완료 세션을 포함합니다. 세션 수는 실제 교육생 수와 다릅니다. 날짜가 없는 기록은 기간 필터에서 제외됩니다.', 'Includes historical, test and incomplete sessions. Session counts are not participant counts. Undated records are excluded by date filters.'); panel.appendChild(note);
      const controls = document.createElement('div'); controls.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:center'; panel.appendChild(controls);
      function button(text, action) { const b = document.createElement('button'); b.textContent = text; b.style.cssText = 'padding:8px;background:#334155;color:white;border:1px solid #64748b;border-radius:6px;cursor:pointer'; b.onclick = action; controls.appendChild(b); return b; }
      button(t('서버 새로고침', 'Refresh server'), () => refresh(render)).disabled = state.loading;
      const exportBtn = button(t('현재 조회 JSON 백업', 'Export current view JSON'), () => download('disaster-sessions-' + new Date().toISOString().slice(0,10) + '.json', JSON.stringify({ format: 'disaster-session-recovery-v2', exported_at: new Date().toISOString(), sessions: records(), original_imports: state.rawImports }, null, 2)));
      exportBtn.title = t('문항별 답변과 모드별 결과 포함', 'Includes individual answers and mode results');
      button(t('현재 조회 CSV', 'Export current view CSV'), () => {
        const cols = ['session_id','local_id','game','sources','nickname','started_at','ended_at','total_score','max_level','max_streak','device'];
        const cell = value => { let v = String(Array.isArray(value) ? value.join('|') : value ?? ''); if (/^[=+@\-\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
        download('disaster-sessions.csv', '\uFEFF' + [cols, ...records().map(s => cols.map(k => s[k]))].map(r => r.map(cell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
      });
      const file = document.createElement('input'); file.type = 'file'; file.accept = '.json,application/json'; file.hidden = true; panel.appendChild(file);
      button(t('기록 JSON 가져오기', 'Import records JSON'), () => file.click());
      file.onchange = async () => { try { const p = JSON.parse(await file.files[0].text()); const imported = p.live ? fromFirebase(p) : fromResearch(Array.isArray(p) ? { sessions: p } : p, 'backup'); state.imports = merge([...state.imports, ...imported]); state.rawImports.push(p); state.status = t('가져온 세션', 'Imported sessions') + ': ' + imported.length + ' · ' + t('아직 서버에 업로드하지 않았습니다.', 'Not yet uploaded to the server.'); render(); } catch (_) { state.status = t('지원되는 세션 JSON 파일인지 확인해 주세요.', 'Please select a valid session JSON export.'); render(); } };
      button(t('서버에 없는 기록 복구', 'Recover missing server records'), async () => {
        if (!state.loaded) { state.status = t('먼저 서버 조회를 완료해 주세요.', 'Load server records successfully first.'); render(); return; }
        const serverIds = new Set(state.remote.map(identity)), fps = new Set(state.remote.map(fingerprint).filter(Boolean));
        const missing = all().filter(s => !s.sources.includes('server') && !serverIds.has(identity(s)) && !fps.has(fingerprint(s)));
        const known = missing.filter(s => ['kr','en'].includes(s.game) && s.started_at && s.nickname);
        if (!known.length) { state.status = t('복구할 새 기록이 없습니다. 언어·시작 시각·닉네임이 없는 기록은 원본 백업에 보존됩니다.', 'No new eligible records. Records without language, start time or nickname remain in the JSON backup.'); render(); return; }
        if (!confirm(t('원본을 보존하면서 기존 데이터 서버에 누락 세션을 복구합니다. 건수: ', 'Recover missing sessions to the existing data server, preserving originals. Count: ') + known.length)) return;
        try { for (const game of ['kr','en']) { const sessions = known.filter(s => s.game === game); if (!sessions.length) continue; const result = await request(api + '/api/recover', {method:'POST', headers:{'Content-Type':'application/json',Authorization:'Bearer '+root.__adminToken}, body:JSON.stringify({game,device_id:'admin-recovery-v2',sessions})}); if (result.status !== 'ok') throw new Error('Recovery not acknowledged'); }
          await refresh(render);
        } catch (e) { state.status = errorMessage(e,lang) + ' ' + t('원본은 그대로 보존됩니다.', 'Originals have been preserved.'); render(); }
      });
      function select(label, name, options) { const el = document.createElement('select'); el.setAttribute('aria-label', label); options.forEach(([value,text]) => { const opt = document.createElement('option'); opt.value=value; opt.textContent=text; el.appendChild(opt); }); el.value=state[name]; el.onchange=()=>{state[name]=el.value;render();}; controls.appendChild(el); }
      select(t('언어','Language'), 'game', [['all',t('한글·영문 전체','All languages')],['kr','KR'],['en','EN'],['unknown',t('언어 미확인','Unknown language')]]);
      select(t('자료 출처','Data source'), 'source', [['all',t('모든 출처','All sources')],['server',t('서버','Server')],['browser',t('이 브라우저','This browser')],['browser-legacy',t('브라우저 과거 자료','Legacy browser')],['archive',t('과거 기본 자료','Historical archive')],['backup',t('가져온 백업','Imported backup')],['firebase-backup','Firebase backup']]);
      for (const name of ['from','to']) { const el=document.createElement('input'); el.type='date'; el.value=state[name]; el.setAttribute('aria-label',name==='from'?t('시작일','From date'):t('종료일','To date')); el.onchange=()=>{state[name]=el.value;render();}; controls.appendChild(el); }
      const search=document.createElement('input'); search.type='search'; search.placeholder=t('닉네임 또는 세션 ID 검색','Search nickname or session ID'); search.setAttribute('aria-label',search.placeholder); search.value=state.search; search.onchange=()=>{state.search=search.value;render();}; controls.appendChild(search);
      container.prepend(panel);
    }
    return { records, refresh, mount, state };
  }
  root.GameData = { arr, normalize, merge, fromResearch, fromFirebase, request, login, errorMessage, createStore, createAdmin, warning };
})(typeof window !== 'undefined' ? window : globalThis);
