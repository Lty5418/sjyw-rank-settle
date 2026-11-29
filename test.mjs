// 结算判定纯函数单元测试：node test.mjs
import { detectAnomalies, judgeMatch, rulesFor } from './worker.js';

let pass = 0, fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log('  ✅', name); }
  else { fail++; console.log('  ❌', name); }
}
const R = rulesFor('RK-1V1-A');
const baseMatch = {
  startMs: 1000, teamA: [1, 2], teamB: [3, 4], mapId: 'RK-1V1-A', expectedHumans: 4,
};
function entry(o) {
  return Object.assign({ uid: 1, team: 0, finishMs: 30000, progress: 100, kills: 3, submitMs: 31000 }, o);
}

console.log('\n=== 异常检测 ===');
ok('正常数据不判作弊', detectAnomalies(entry({}), baseMatch, R).valid === true);
ok('不在名单 → 作弊', detectAnomalies(entry({ uid: 999 }), baseMatch, R).fatal.includes('not_participant'));
ok('队伍不符 → 作弊', detectAnomalies(entry({ uid: 1, team: 1 }), baseMatch, R).fatal.includes('team_mismatch'));
ok('时间过短 → 作弊', detectAnomalies(entry({ finishMs: 500 }), baseMatch, R).fatal.includes('time_impossible'));
ok('时间超在线时长 → 作弊', detectAnomalies(entry({ finishMs: 60000, submitMs: 31000 }), baseMatch, R).fatal.includes('finish_future'));
ok('击杀超上限 → 作弊', detectAnomalies(entry({ kills: 999 }), baseMatch, R).fatal.includes('kills_over_cap'));
ok('整局过短 → 作弊', detectAnomalies(entry({ submitMs: 3000, finishMs: 12000 }), baseMatch, R).fatal.includes('suspicious_fast'));
ok('通关但进度不足 → 作废', (() => { const r = detectAnomalies(entry({ progress: 50 }), baseMatch, R); return !r.cheating && r.invalid.includes('progress_incomplete') && !r.valid; })());

console.log('\n=== 胜负判定 ===');
const sub = (o) => Object.assign({ uid: 1, team: 0, finishMs: null, progress: 0, kills: 0, valid: true }, o);
ok('先到终点队胜', judgeMatch(baseMatch, [sub({ uid: 1, team: 0, finishMs: 30000, progress: 100 }), sub({ uid: 3, team: 1, finishMs: 35000, progress: 100 })]).winnerTeam === 0);
ok('都未通关按进度', judgeMatch(baseMatch, [sub({ uid: 1, team: 0, progress: 60 }), sub({ uid: 3, team: 1, progress: 40 })]).winnerTeam === 0);
ok('进度平按击杀', judgeMatch(baseMatch, [sub({ uid: 1, team: 0, progress: 60, kills: 2 }), sub({ uid: 3, team: 1, progress: 60, kills: 5 })]).winnerTeam === 1);
ok('全平判平局', judgeMatch(baseMatch, [sub({ uid: 1, team: 0, progress: 60, kills: 2 }), sub({ uid: 3, team: 1, progress: 60, kills: 2 })]).draw === true);
ok('无效数据被排除', judgeMatch(baseMatch, [sub({ uid: 1, team: 0, finishMs: 100, progress: 100, valid: false }), sub({ uid: 3, team: 1, progress: 80 })]).winnerTeam === 1);
ok('作弊者虽先到但不计', (() => {
  const subs = [sub({ uid: 1, team: 0, finishMs: 20000, progress: 100, valid: false }), sub({ uid: 3, team: 1, finishMs: 30000, progress: 100, valid: true })];
  return judgeMatch(baseMatch, subs).winnerTeam === 1;
})());

console.log('\n=== 规则表 ===');
ok('地图规则覆盖默认值', rulesFor('RK-1V1-A').minClearMs === 12000);
ok('未知地图用默认', rulesFor('UNKNOWN').minClearMs === 10000);

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
