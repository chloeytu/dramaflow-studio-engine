import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { resolve } from 'node:path';

test('shared screenplay text adapter accepts only complete SSE and never saves reasoning text', () => {
  const adapter = resolve('scripts/adapters/screenplay-text-provider.py');
  const code = String.raw`
import importlib.util,json
s=importlib.util.spec_from_file_location('sn',${JSON.stringify(adapter)});m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
events=[{'id':'r1','model':'glm-5.2','choices':[{'index':0,'delta':{'reasoning_content':'PRIVATE_REASONING','content':''},'finish_reason':None}]},{'choices':[{'index':0,'delta':{'content':'正文'},'finish_reason':None}]},{'choices':[{'index':0,'delta':{},'finish_reason':'stop'}]}]
raw=[('data:'+json.dumps(x)+'\n').encode() for x in events]+[b'data: [DONE]\n']
text,meta=m.parse_sse(raw);assert text=='正文' and 'PRIVATE_REASONING' not in text and meta['finish_reason']=='stop'
failures=[[b'data: {bad}\n'],[('data:'+json.dumps(events[1])+'\n').encode()]]
for raw in failures:
 try:m.parse_sse(raw);raise AssertionError('accepted incomplete stream')
 except m.ProviderFailure:pass
try:m.parse_sse([('data:'+json.dumps(events[1])+'\n').encode()]);raise AssertionError('accepted abruptly closed stream')
except m.ProviderFailure as e:
 assert e.category=='stream_closed_without_terminal_event'
 assert e.diagnostics['stream_done'] is False and e.diagnostics['finish_reason'] is None
 assert e.diagnostics['content_chunks']==1 and '正文' not in json.dumps(e.diagnostics,ensure_ascii=False)
try:m.parse_sse([('data:'+json.dumps(events[2])+'\n').encode()]);raise AssertionError('accepted missing DONE')
except m.ProviderFailure as e:assert e.category=='stream_missing_done' and e.diagnostics['finish_reason']=='stop'
print('ok')`;
  const result = spawnSync('python3', ['-c', code], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'ok');
});

test('shared adapter has provider-specific model allow-lists and no project discovery input', () => {
  const adapter = resolve('scripts/adapters/screenplay-text-provider.py');
  const inspect = String.raw`
import importlib.util,json
s=importlib.util.spec_from_file_location('provider',${JSON.stringify(adapter)});m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
print(json.dumps({'providers':{k:sorted(v['models']) for k,v in m.PROVIDERS.items()},'max_prompt_bytes':m.MAX_PROMPT_BYTES,'max_output_tokens':m.MAX_OUTPUT_TOKENS}))`;
  const allow = spawnSync('python3', ['-c', inspect], { encoding: 'utf8' });
  assert.equal(allow.status, 0, allow.stderr);
  assert.deepEqual(JSON.parse(allow.stdout), { providers: { sensenova: ['deepseek-v4-flash', 'glm-5.2'] },
    max_prompt_bytes: 900_000, max_output_tokens: 65_536 });
  const result = spawnSync('python3', ['scripts/adapters/screenplay-text-provider.py', '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /sensenova/);
  assert.doesNotMatch(result.stdout, /project|directory|workspace/i);
});
