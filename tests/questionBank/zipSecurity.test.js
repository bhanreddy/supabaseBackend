import test from 'node:test';
import assert from 'node:assert/strict';
import {deflateRawSync} from 'node:zlib';
import {readBundleZip,safeBundlePath} from '../../services/questionBank/bundleReader.js';
function archive(entries){
  const locals=[],central=[];let offset=0;
  for(const e of entries){const name=Buffer.from(e.name),data=e.data||Buffer.alloc(0),packed=e.deflate?deflateRawSync(data):data,l=Buffer.alloc(30),c=Buffer.alloc(46);
    l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);l.writeUInt16LE(e.flags||0,6);l.writeUInt16LE(e.deflate?8:0,8);l.writeUInt32LE(e.crc||0,14);l.writeUInt32LE(packed.length,18);l.writeUInt32LE(e.expanded??data.length,22);l.writeUInt16LE(name.length,26);
    c.writeUInt32LE(0x02014b50);c.writeUInt16LE(0x0314,4);c.writeUInt16LE(20,6);c.writeUInt16LE(e.flags||0,8);c.writeUInt16LE(e.deflate?8:0,10);c.writeUInt32LE(e.crc||0,16);c.writeUInt32LE(packed.length,20);c.writeUInt32LE(e.expanded??data.length,24);c.writeUInt16LE(name.length,28);c.writeUInt32LE(((e.mode||0x81a4)*65536)>>>0,38);c.writeUInt32LE(offset,42);
    locals.push(l,name,packed);central.push(c,name);offset+=l.length+name.length+packed.length;
  }
  const cd=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(cd.length,12);end.writeUInt32LE(offset,16);return Buffer.concat([...locals,cd,end]);
}
test('ZIP rejects traversal, absolute, drive, UNC, controls, duplicate Unicode/case paths and symlinks',()=>{
  for(const name of ['../secret','assets/../secret','/root','C:/root','\\\\host\\share','assets//file','assets/./file','assets/\0file'])assert.throws(()=>readBundleZip(archive([{name}])),e=>e.code==='UNSAFE_BUNDLE_PATH');
  for(const names of [['assets/a','ASSETS/A'],['assets/é','assets/e\u0301']])assert.throws(()=>readBundleZip(archive(names.map(name=>({name})))),e=>e.code==='ZIP_DUPLICATE_PATH');
  assert.throws(()=>readBundleZip(archive([{name:'assets/student/v01-r1.png',mode:0xa1ff}])),e=>e.code==='ZIP_ENTRY_REJECTED');
  assert.throws(()=>readBundleZip(archive([{name:'evil.exe'}])),e=>e.code==='ZIP_ENTRY_REJECTED');
  assert.throws(()=>readBundleZip(archive([{name:'encrypted.json',flags:1}])),e=>e.code==='ZIP_ENTRY_REJECTED');
});
test('ZIP rejects oversized headers, compression bombs, header drift, CRC errors and truncation',()=>{
  assert.throws(()=>readBundleZip(archive([{name:'large.json',expanded:26*1024*1024}])),e=>e.code==='ZIP_EXPANSION_LIMIT');
  assert.throws(()=>readBundleZip(archive([{name:'bomb.json',data:Buffer.alloc(2*1024*1024),deflate:true}])),e=>e.code==='ZIP_EXPANSION_LIMIT');
  const drift=archive([{name:'draft/questions.json'}]);drift[30]=120;assert.throws(()=>readBundleZip(drift),e=>e.code==='ZIP_HEADER_MISMATCH');
  assert.throws(()=>readBundleZip(archive([{name:'draft/questions.json',data:Buffer.from('[]')}])) ,e=>e.code==='ZIP_CHECKSUM_INVALID');
  assert.throws(()=>readBundleZip(archive([{name:'safe'}]).subarray(0,25)),e=>e.code==='ZIP_INVALID');
  assert.equal(readBundleZip(archive([{name:'tools/never_execute.py',data:Buffer.from('raise SystemExit()')}])).size,0);
});
