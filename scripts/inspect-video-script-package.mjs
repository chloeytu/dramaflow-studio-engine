// Read-only PyInstaller/Python 3.10 constant inspection. Never executes package code.
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';

class MarshalReader {
  constructor(data) { this.data = data; this.at = 0; this.refs = []; }
  int() { const value = this.data.readInt32LE(this.at); this.at += 4; return value; }
  bytes(size) { const value = this.data.subarray(this.at, this.at + size); this.at += size; return value; }
  read() {
    const tag = this.data[this.at++]; const type = String.fromCharCode(tag & 127);
    const ref = tag & 128 ? this.refs.push(null) - 1 : -1;
    let value;
    if (type === '0') return undefined;
    if (type === 'N') value = null;
    else if (type === 'F') value = false;
    else if (type === 'T') value = true;
    else if (type === 'i') value = this.int();
    else if (type === 'g') { value = this.data.readDoubleLE(this.at); this.at += 8; }
    else if (type === 'l') { const count = this.int(); let n = 0n; for (let i = 0; i < Math.abs(count); i++) { n += BigInt(this.data.readUInt16LE(this.at)) << BigInt(i * 15); this.at += 2; } value = Number(count < 0 ? -n : n); }
    else if (type === 'r') value = this.refs[this.int()];
    else if (type === 's') value = this.bytes(this.int());
    else if (['u', 't', 'a', 'A'].includes(type)) value = this.bytes(this.int()).toString('utf8');
    else if (['z', 'Z'].includes(type)) value = this.bytes(this.data[this.at++]).toString('utf8');
    else if (['(', ')', '[', '<', '>'].includes(type)) { const count = type === ')' ? this.data[this.at++] : this.int(); value = []; if (ref >= 0) this.refs[ref] = value; for (let i = 0; i < count; i++) value.push(this.read()); }
    else if (type === '{') { value = []; if (ref >= 0) this.refs[ref] = value; while (true) { const key = this.read(); if (key === undefined) break; value.push([key, this.read()]); } }
    else if (type === 'c') { value = { kind: 'code' }; if (ref >= 0) this.refs[ref] = value; for (const key of ['argcount', 'posonly', 'kwonly', 'locals', 'stack', 'flags']) value[key] = this.int(); for (const key of ['bytecode', 'constants', 'names', 'varnames', 'freevars', 'cellvars', 'filename', 'name']) value[key] = this.read(); value.line = this.int(); value.lnotab = this.read(); }
    else throw new Error(`Unsupported marshal tag ${type} at ${this.at - 1}`);
    if (ref >= 0) this.refs[ref] = value;
    return value;
  }
}

const filename = process.argv[2];
if (!filename) throw new Error('Usage: node scripts/inspect-video-script-package.mjs PACKAGE.exe [module-regex] [function-regex]');
const data = readFileSync(filename);
const cookie = data.lastIndexOf(Buffer.from([77, 69, 73, 12, 11, 10, 11, 14]));
if (cookie < 0 || data.readUInt32BE(cookie + 20) !== 310) throw new Error('Expected Python 3.10 PyInstaller archive');
const start = cookie + 88 - data.readUInt32BE(cookie + 8);
const toc = start + data.readUInt32BE(cookie + 12), end = toc + data.readUInt32BE(cookie + 16);
let pyz;
for (let i = toc; i < end;) { const size = data.readUInt32BE(i); const name = data.subarray(i + 18, i + size).toString().replace(/\0+$/, ''); if (name === 'PYZ.pyz') { const offset = start + data.readUInt32BE(i + 4); pyz = data.subarray(offset, offset + data.readUInt32BE(i + 8)); } i += size; }
if (!pyz) throw new Error('PYZ missing');
const modules = new MarshalReader(pyz.subarray(pyz.readUInt32BE(8))).read();
console.log(JSON.stringify({ filename, sha256: createHash('sha256').update(data).digest('hex'), modules: modules.length }));
const filter = new RegExp(process.argv[3] || 'video|transcri|worker|app|config|gui', 'i');
const functionFilter = process.argv[4] ? new RegExp(process.argv[4], 'i') : null;
// Python 3.10 wordcode, inspected as data only (no imports/execution of bundled code).
const opnames = {1:'POP_TOP',2:'ROT_TWO',3:'ROT_THREE',4:'DUP_TOP',9:'NOP',10:'UNARY_POSITIVE',11:'UNARY_NEGATIVE',12:'UNARY_NOT',19:'BINARY_POWER',20:'BINARY_MULTIPLY',22:'BINARY_MODULO',23:'BINARY_ADD',24:'BINARY_SUBTRACT',25:'BINARY_SUBSCR',26:'BINARY_FLOOR_DIVIDE',27:'BINARY_TRUE_DIVIDE',28:'INPLACE_FLOOR_DIVIDE',29:'INPLACE_TRUE_DIVIDE',55:'INPLACE_ADD',56:'INPLACE_SUBTRACT',57:'INPLACE_MULTIPLY',60:'STORE_SUBSCR',61:'DELETE_SUBSCR',68:'GET_ITER',71:'LOAD_BUILD_CLASS',83:'RETURN_VALUE',87:'POP_BLOCK',89:'POP_EXCEPT',90:'STORE_NAME',92:'UNPACK_SEQUENCE',93:'FOR_ITER',95:'STORE_ATTR',97:'STORE_GLOBAL',100:'LOAD_CONST',101:'LOAD_NAME',102:'BUILD_TUPLE',103:'BUILD_LIST',104:'BUILD_SET',105:'BUILD_MAP',106:'LOAD_ATTR',107:'COMPARE_OP',108:'IMPORT_NAME',109:'IMPORT_FROM',110:'JUMP_FORWARD',111:'JUMP_IF_FALSE_OR_POP',112:'JUMP_IF_TRUE_OR_POP',113:'JUMP_ABSOLUTE',114:'POP_JUMP_IF_FALSE',115:'POP_JUMP_IF_TRUE',116:'LOAD_GLOBAL',117:'IS_OP',118:'CONTAINS_OP',121:'JUMP_IF_NOT_EXC_MATCH',122:'SETUP_FINALLY',124:'LOAD_FAST',125:'STORE_FAST',126:'DELETE_FAST',130:'RAISE_VARARGS',131:'CALL_FUNCTION',132:'MAKE_FUNCTION',133:'BUILD_SLICE',135:'LOAD_CLOSURE',136:'LOAD_DEREF',137:'STORE_DEREF',141:'CALL_FUNCTION_KW',142:'CALL_FUNCTION_EX',143:'SETUP_WITH',144:'EXTENDED_ARG',145:'LIST_APPEND',146:'SET_ADD',147:'MAP_ADD',148:'LOAD_CLASSDEREF',154:'SETUP_ASYNC_WITH',155:'FORMAT_VALUE',156:'BUILD_CONST_KEY_MAP',157:'BUILD_STRING',160:'LOAD_METHOD',161:'CALL_METHOD',162:'LIST_EXTEND',163:'SET_UPDATE',164:'DICT_MERGE',165:'DICT_UPDATE'};
function disassemble(code) {
  let extended = 0; const result = [];
  for (let at = 0; at < code.bytecode.length; at += 2) {
    const op = code.bytecode[at], arg = extended + code.bytecode[at + 1];
    extended = op === 144 ? arg * 256 : 0;
    let value = arg;
    if (op === 100) value = code.constants[arg]?.kind === 'code' ? `<code ${code.constants[arg].name}>` : code.constants[arg];
    if ([90,95,97,101,106,108,109,116,160].includes(op)) value = code.names[arg];
    if ([124,125,126].includes(op)) value = code.varnames[arg];
    if (op === 107) value = ['<','<=','==','!=','>','>='][arg];
    result.push([at / 2, opnames[op] ?? `OP_${op}`, value]);
  }
  return result;
}
function walk(code, prefix = '') {
  if (!code || code.kind !== 'code') return;
  const name = `${prefix}${code.name}`;
  if (functionFilter.test(name)) {
    const constants = code.constants.filter(x => x?.kind !== 'code' && !Buffer.isBuffer(x));
    console.log(JSON.stringify({ function: name, line: code.line, names: code.names, constants }));
    if (process.argv.includes('--dis')) console.log(JSON.stringify({ function: name, instructions: disassemble(code) }));
  }
  for (const child of code.constants) if (child?.kind === 'code') walk(child, `${name}.`);
}
for (const [name, entry] of modules) {
  if (!filter.test(name)) continue;
  if (!functionFilter) console.log(name);
  else { const [, offset, length] = entry; const code = new MarshalReader(inflateSync(pyz.subarray(offset, offset + length))).read(); walk(code, `${name}:`); }
}
