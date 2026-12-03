import { describe, it, expect, vi } from 'vitest';
import vm from 'node:vm';
import fs from 'node:fs';

function runtime(fetch = vi.fn()) {
  const values = new Map();
  const context = { console, AbortController, setTimeout, clearTimeout, fetch,
    localStorage: { getItem: k => values.get(k) || null, setItem: (k,v) => values.set(k,v) } };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../data_reliability.js', import.meta.url), 'utf8'), context);
  return { ...context.GameData, context, values };
}

describe('private learner data recovery', () => {
  it('maps SQL JSON strings, zero values and correctness without converting false to true', () => {
    const d = runtime();
    const [s] = d.fromResearch({data:{sessions:[{session_id:'S1',device_info:'desktop|EN',modes_completed:'["quiz"]'}],mode_results:[{session_id:'S1',correct_answers:0,total_questions:1}],question_responses:[{session_id:'S1',selected_answer:'0',is_correct:0,time_taken_sec:0}]}});
    expect(s.game).toBe('en'); expect(s.modes_completed).toEqual(['quiz']); expect(s.answers[0].correct).toBe(false); expect(s.answers[0].time_sec).toBe(0); expect(s.modes[0].correct).toBe(0);
  });
  it('deduplicates copied sources but preserves repeated attempts and distinct languages', () => {
    const d = runtime(), a = {mode:'quiz',question_id:'1',selected:'0',correct:false,time_sec:3};
    const common = {nickname:'Learner',started_at:'2026-08-01T10:00:00Z',answers:[a,a]};
    const result=d.merge([{...common,game:'kr',sources:['browser']},{...common,game:'kr',session_id:'S1',sources:['server']},{...common,game:'en'}]);
    expect(result).toHaveLength(2); expect(result[0].answers).toHaveLength(2); expect(result[0].sources).toContain('server');
  });
  it('does not double count the documented EMERGO to SURGE rename', () => {
    const d=runtime(), common={session_id:'S1',nickname:'A',started_at:'2026-04-16'};
    const records=d.merge([{...common,modes:[{mode:'emergo_chain',score:10,total:0,correct:0,time_sec:18}]},{...common,modes:[{mode:'surge_chain',score:10,total:0,correct:0,time_sec:18}]}]);
    expect(records[0].modes).toHaveLength(1); expect(records[0].modes[0].mode).toBe('surge_chain'); expect(records[0].modes[0].original_mode).toBe('emergo_chain');
  });
  it('preserves undated Firebase orphan answers instead of attaching them to an unrelated learner', () => {
    const d=runtime(); const records=d.fromFirebase({live:{kr:{answers:{null:{key:{mode:'quiz',question_id:'q',correct:true}}}},en:{students:{S2:{nickname:'EN',score:4}}}}});
    expect(records).toHaveLength(2); expect(records[0].orphaned).toBe(true); expect(records[0].answers).toHaveLength(1); expect(records[0].started_at).toBeUndefined();
  });
  it('saves answers before completion, keeps the second mode, and retains more than 500 sessions', () => {
    const d=runtime(), store=d.createStore('en');
    store.updateCurrentSession({nickname:'A'}); store.addAnswer({question_id:'q1'}); store.finishSession({total_score:3}); store.addAnswer({question_id:'q2'}); store.finishSession({total_score:6});
    expect(store.getSessions()).toHaveLength(1); expect(JSON.parse(d.values.get(store._key))[0].answers).toHaveLength(2);
    for(let i=0;i<501;i++) store.saveSession({local_id:'test-'+i,nickname:'T'});
    expect(store.getSessions()).toHaveLength(502);
    expect(d.createStore('kr').getSessions()).toHaveLength(0);
  });
  it('never overwrites the legacy shared browser history', () => {
    const d=runtime(); d.values.set('disaster_med_sessions','[{"nickname":"historic"}]'); d.createStore('kr').updateCurrentSession({nickname:'new'});
    expect(d.values.get('disaster_med_sessions')).toBe('[{"nickname":"historic"}]');
  });
  it('rejects invalid credentials without retrying or storing the password', async () => {
    const fetch=vi.fn().mockResolvedValue({ok:false,status:401}),d=runtime(fetch);
    await expect(d.login('https://example.invalid','not-a-real-secret')).rejects.toMatchObject({status:401});
    expect(fetch).toHaveBeenCalledTimes(1); expect(d.values.size).toBe(0);
  });
  it('retains local records when server loading fails and distinguishes network errors', async () => {
    const d=runtime(vi.fn().mockResolvedValue({ok:false,status:403})), store=d.createStore('en'); store.updateCurrentSession({nickname:'saved',started_at:'2026-12-02T00:00:00Z'});
    const admin=d.createAdmin('https://example.invalid',store,'en'); await admin.refresh(()=>{});
    expect(admin.records()).toHaveLength(1); expect(admin.state.loaded).toBe(false); expect(admin.state.status).toContain('does not establish');
    admin.state.from='2026-08-01'; admin.state.to='2026-12-03'; expect(admin.records()).toHaveLength(1);
  });
});

describe('game tracking integration', () => {
  it('keeps English answers and both mode results when the server is offline', async () => {
    const d=runtime(vi.fn().mockRejectedValue(new Error('offline'))), c=d.context;
    c.navigator={userAgent:'desktop'}; c.G={nickname:'local test',team:'',score:6,level:1,maxStreak:1,modesCompleted:new Set(['quiz'])}; c.GameData.warning=()=>{};
    const code=fs.readFileSync(new URL('../app.js',import.meta.url),'utf8'); const start=code.indexOf('const Tracker = {'),end=code.indexOf('\n};',start)+3;
    vm.runInContext("const TRACKING_API='https://example.invalid'; const LocalStore=GameData.createStore('en');"+code.slice(start,end)+';window.tracker=Tracker;window.local=LocalStore;',c);
    await c.tracker.startSession('local test'); c.tracker.startMode('quiz'); c.tracker.startQuestion(); await c.tracker.recordAnswer('q1','A',true); await c.tracker.endMode(3); await c.tracker.endSession(3,1,1,['quiz']);
    c.tracker.startMode('triage'); c.tracker.startQuestion(); await c.tracker.recordAnswer('q2','B',false); await c.tracker.endMode(3); await c.tracker.endSession(6,1,1,['quiz','triage']);
    const [session]=c.local.getSessions(); expect(session.answers).toHaveLength(2); expect(session.modes).toHaveLength(2); expect(session.sync_pending).toBe(true);
  });
  it('does not cache authenticated analytics and uses distinct worker caches per language', () => {
    const code=fs.readFileSync(new URL('../sw.js',import.meta.url),'utf8');
    expect(code).toContain('event.respondWith(fetch(req))'); expect(code).toMatch(/dmsurvival-(?:kr|en)-v2026.12.03-data/);
    expect(code).toContain("k.startsWith('static-dmsurvival-v')");
  });
});
