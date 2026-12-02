const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const read = f => fs.readFileSync(require('node:path').join(__dirname,'..',f),'utf8');
const ctx = vm.createContext({ window:{} });
vm.runInContext(read('Code.gs'),ctx);
const ui = read('AdminImport.jsx');
const parse = vm.runInContext(ui.slice(ui.indexOf('const parseOfferingsFile'),ui.indexOf('// ── Parse students_i.xlsx'))+'\nparseOfferingsFile',ctx);
function parseRows(rows) {
  ctx.window.XLSX = { read:()=>({SheetNames:['S'],Sheets:{S:rows}}),utils:{sheet_to_json:x=>x} };
  return parse({arrayBuffer:async()=>new ArrayBuffer(0)});
}
const mock = data => ({
  getLastRow:()=>data.length,
  getDataRange:()=>({getValues:()=>data.map(r=>r.slice())}),
  getRange(r,c){return {setNumberFormat(){},setValue(v){data[r-1][c-1]=v},
    setValues(rows){rows.forEach((row,i)=>{data[r+i-1]??=[];row.forEach((v,j)=>data[r+i-1][c+j-1]=v)})}}}
});
(async()=>{
  const header = ['#','รหัสวิชา','ชื่อวิชา','SEC','ประเภท'];
  const rows = [
    ['0000001 อาจารย์ทดสอบ'],header,[1,'30105','วิชาทดสอบ','2','ปกติ'],
    ['0000002 ผู้ช่วยศาสตราจารย์ทดสอบ'],header,[1,'0030105','วิชาทดสอบ','001','ปกติ'],
    ['c900001 อาจารย์ทดสอบรหัส C'],header,[1,'0030105','วิชาทดสอบ','001','ปกติ']
  ];
  const {teachers,map}=await parseRows(rows);
  assert.equal(teachers.length,3);
  assert.equal(teachers[1].courses.length,1);
  assert.equal(teachers[2].teacherId,'C900001');
  assert.equal(map['0030105_001'].teacherIds.join(','),'0000002,C900001');
  await assert.rejects(parseRows([rows[0],header,rows[2],['D900001 Unsupported'],rows[5]]));
  await assert.rejects(parseRows([...rows,rows[0],header,rows[2]]));
  const users=[['username','password','role','ชื่อ','active'],[1,'existing-test','teacher','old','0030105']];
  const students=[['semester','courseCode','section','courseName','teacher'],['1/2569',30105,1,'old','wrong'],
    ['3/2568',30105,1,'old','other semester'],['1/2569',99999,1,'old','untouched']];
  const saved={'1/2569':{'0030105_001':{teacherId:'0000001'},'0099999_001':{keep:true}},'3/2568':{keep:true}};
  const db={users:mock(users),students:mock(students)};
  ctx.getSheet=n=>db[n];ctx.getProp=()=>saved;ctx.setProp=()=>{};
  let result=ctx.importCourseOfferings('1/2569',teachers);
  assert.equal(result.success,true);
  assert.equal(result.imported,2);assert.equal(result.synced,1);assert.equal(result.created,2);
  assert.equal(saved['1/2569']['0030105_001'].teacherIds.join(','),'0000002,C900001');
  assert.equal(saved['1/2569']['0099999_001'].keep,true);
  assert.equal(saved['3/2568'].keep,true);
  assert.equal(students[2][4],'other semester');assert.equal(students[3][4],'untouched');
  assert.equal(users[1][1],'existing-test');
  assert.equal(users.find(r=>r[0]==='C900001')[1],'');
  assert.equal(ctx.verifyPassword('',''),false);
  assert.equal(ctx.verifyPassword('C900001',''),false);
  assert.equal(ctx.teacherUsername('c900001'),'C900001');
  assert.equal(ctx.teacherUsername(1),'0000001');
  assert.equal(ctx.getCourseOfferings('1/2569',{role:'teacher',username:'C900001'}).data['0030105_001'].teacherIds.length,2);
  result=ctx.importCourseOfferings('1/2569',teachers);
  assert.equal(result.created,0);
  const before=JSON.stringify([users,students,saved]);
  assert.equal(ctx.importCourseOfferings('1/2569',[teachers[0],teachers[0]]).success,false);
  assert.equal(JSON.stringify([users,students,saved]),before);
  if(process.argv.includes('--rows')) {
    const fixture=JSON.parse(fs.readFileSync(0,'utf8').replace(/^\uFEFF/,''));
    const actual=await parseRows(fixture);
    assert.equal(actual.teachers.length,114);
    assert.equal(actual.teachers.reduce((sum,t)=>sum+t.courses.length,0),387);
    assert.equal(Object.keys(actual.map).length,261);
    assert.equal(actual.teachers.find(t=>t.teacherId==='0000356').courses.map(c=>c.section).join(','),'001,002,008,009');
    assert.equal(actual.teachers.filter(t=>t.teacherId.startsWith('C')).length,3);
    const uploaded=ctx.importCourseOfferings('2/2569',actual.teachers);
    assert.equal(uploaded.imported,261);
    for(const [key,value] of Object.entries(actual.map))
      assert.equal(saved['2/2569'][key].teacherIds.join(','),value.teacherIds.join(','));
    const zlib = require('node:zlib'), crypto = require('node:crypto');
    const blob = value => {
      const bytes = Buffer.from(value);
      return { getBytes:()=>bytes, getDataAsString:()=>bytes.toString('utf8') };
    };
    const data = {courseOfferings:JSON.stringify(saved['3/2568'])};
    const props = {
      getProperty:k=>data[k], getProperties:()=>({...data}),
      setProperty:(k,v)=>{assert(Buffer.byteLength(v)<=9000);data[k]=v;},
      setProperties(o){for(const [k,v] of Object.entries(o))this.setProperty(k,v);},
      deleteProperty:k=>{delete data[k];}
    };
    const live = vm.createContext({
      PropertiesService:{getScriptProperties:()=>props},
      Utilities:{
        getUuid:crypto.randomUUID, newBlob:blob,
        base64Encode:v=>Buffer.from(v).toString('base64'),
        base64Decode:v=>Buffer.from(v,'base64'),
        gzip:b=>blob(zlib.gzipSync(b.getBytes())),
        ungzip:b=>blob(zlib.gunzipSync(b.getBytes()))
      }
    });
    vm.runInContext(read('Code.gs'),live);
    assert.equal(live.getProp('courseOfferings').keep,true);
    live.setProp('courseOfferings',saved);
    assert(Object.keys(data).filter(k=>k!=='courseOfferings').length>1);
    assert.equal(JSON.stringify(live.getProp('courseOfferings')),JSON.stringify(saved));
    const oldKeys = Object.keys(data).filter(k=>k!=='courseOfferings');
    delete saved['2/2569'];
    live.setProp('courseOfferings',saved);
    assert(oldKeys.every(k=>!(k in data)));
    assert.equal(JSON.stringify(live.getProp('courseOfferings')),JSON.stringify(saved));
    console.log('Verified saved workbook: 114 teachers; 387 assignments; 261 classes');
  }
  console.log('PASS: parser, safe account creation, scope, co-teachers, malformed headers, duplicate handling and rerun');
})().catch(e=>{console.error(e);process.exitCode=1});
