import test from 'node:test';
import assert from 'node:assert/strict';
import {knowledgeMatrix} from '../build-local/shared/knowledge-matrix.js';
import {originalityFailures} from '../build-local/server/knowledge-library.js';

const card=(id,caseId,facets,status='published')=>({id,caseId,status,score:{hardFailures:[]},content:{tags:['系统流'],facets}});
test('matrix uses eight explicit dimensions, counts cards and distinct cases without inventing missing labels',()=>{
  const a=card('a','one',{genre:['系统流','系统流'],pressure:['资源限制']});
  const rows=knowledgeMatrix([a,a,card('b','one',{genre:['系统流']}),card('c','two',{}),card('d','three',{genre:['霸总']},'candidate'),card('e','four',{genre:['萌宝']},'suspended')]);
  assert.equal(rows.length,8);
  assert.deepEqual(rows.find(row=>row.key==='genre').entries,[{label:'系统流',cards:2,cases:1,cardIds:['a','b']}]);
  assert.equal(rows[1].eligibleCards,3);assert.equal(rows[1].unclassified,1);
  assert.equal(rows.find(row=>row.key==='voice').unclassified,3);
  assert.equal(rows.find(row=>row.key==='voice').entries.length,0);
  assert.equal(knowledgeMatrix([{...a,score:{hardFailures:['缺少依据']}}])[0].eligibleCards,0);
});
test('new taxonomy fields cannot leak source-specific names into generic cards',()=>{
  assert.ok(originalityFailures({facets:{genre:['金佛专属']}},['金佛'],'').some(reason=>reason.includes('专名')));
});
