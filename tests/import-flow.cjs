// Import flow in any order: names, scores, statuses and recorded grades survive. No Google calls.
// Optional: --files offerings.json scores.json (sheet rows exported from real workbooks)
const fs=require('node:fs'), vm=require('node:vm'), path=require('node:path'), assert=require('node:assert/strict');
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
const ctx=vm.createContext({window:{},Logger:{log(){}}});
vm.runInContext(read('Code.gs'),ctx);
const ui=read('AdminImport.jsx');
const cut=(name,from,to)=>vm.runInContext(ui.slice(ui.indexOf(from),ui.indexOf(to))+'\n'+name,ctx);
const parseStudents=cut('parseStudentsFile','const parseStudentsFile','// ── Parse exam_scores');
const parseScores=cut('parseScoresFile','const parseScoresFile','// ── File select handler');
const parseOfferings=cut('parseOfferingsFile','const parseOfferingsFile','// ── Shared checks');
const file=rows=>{ctx.window.XLSX={read:()=>({SheetNames:['S'],Sheets:{S:rows}}),utils:{sheet_to_json:x=>x}};return {arrayBuffer:async()=>new ArrayBuffer(0)}};
let writes=0;
const sheet=data=>({data,getDataRange:()=>({getValues:()=>data.map(r=>r.slice())}),getLastRow:()=>data.length,deleteRow(n){data.splice(n-1,1)},appendRow(r){data.push(r)},
  getRange(r,c){assert(r>0&&c>0);return{setNumberFormat(){},setValue(v){writes++;data[r-1][c-1]=v},
    setValues(rows){writes++;rows.forEach((row,i)=>{data[r+i-1]??=[];row.forEach((v,j)=>data[r+i-1][c+j-1]=v)})}}}});
const HEADERS=vm.runInContext('SHEET_HEADERS',ctx), sem='1/2569';
let T,props;
const reset=()=>{T={};props={};for(const n of ['students','examScores','users','log'])T[n]=sheet([HEADERS[n].slice()]);};
ctx.getSheet=n=>T[n];ctx.getProp=k=>props[k]||null;ctx.setProp=(k,v)=>{props[k]=v};
const rows=n=>ctx.sheetToObjects(T[n]);
const listRows=people=>[['ลำดับ','รหัสนักศึกษา','รหัสวิชา','หมู่เรียน','เกรด','เกรดวงเล็บ','ชื่อ-สกุล'],...people.map((p,i)=>[i+1,p.studentId,p.courseCode,p.section,'I','E',p.studentName])];
const slim=()=>JSON.stringify(rows('students').map(s=>[s.studentId,s.studentName,s.courseCode,s.section,s.examScore,s.examScoreOutOf30,s.scoreMax,s.scoreNote,s.status]).sort());

async function flow(scores){
  const parsed=(await parseStudents(file(listRows(scores)))).students;
  assert(parsed.every(s=>s.studentName),'names are read from the file');
  const present=scores.filter(s=>s.scoreNote!=='ขาดสอบ').length;
  const check=()=>{const all=rows('students');assert.equal(all.length,scores.length);assert(all.every(s=>s.studentName&&s.examScore));
    assert.equal(all.filter(s=>s.status==='รออาจารย์แก้เกรด').length,present);
    assert.equal(all.filter(s=>s.status==='รอดำเนินการ').length,scores.length-present);};
  reset();ctx.importStudents(parsed,sem,false);const r=ctx.importExamScores(scores,sem);
  assert.equal(r.matched,scores.length);assert.equal(r.advanced,present);check();const listFirst=slim();
  reset();ctx.importExamScores(scores,sem);ctx.importStudents(parsed,sem,false);check();
  assert.equal(slim(),listFirst,'both import orders give the same records');
  // Same list again, without names: nothing is lost and nothing is rewritten.
  writes=0;ctx.importStudents(parsed.map(s=>({...s,studentName:''})),sem,true);assert.equal(writes,0);assert.equal(slim(),listFirst);
  // Recorded work survives a re-import and a clear; only people missing from the file are removed, with a log.
  const first=parsed[0],id={studentId:first.studentId,courseCode:first.courseCode,section:first.section,semester:sem};
  assert.equal(ctx.updateStatus({...id,status:'เสร็จสิ้น',newGrade:'B',by:'t'}).success,true);
  const logs=rows('log').length,dropped=parsed.at(-1);
  const cleared=ctx.importStudents(parsed.slice(0,-1),sem,true,'Tester');
  assert.equal(cleared.removed,1);assert.equal(rows('students').length,scores.length-1);
  const entry=rows('log').at(-1);assert.equal(rows('log').length,logs+1);assert.equal(entry.studentId,dropped.studentId);assert.equal(entry.updatedBy,'Tester');
  ctx.importExamScores(scores,sem);
  const kept=rows('students').find(s=>s.studentId===first.studentId&&s.courseCode===first.courseCode);
  assert.equal(kept.newGrade,'B');assert.equal(kept.status,'เสร็จสิ้น');
}
(async()=>{
  const base={courseCode:'0010102',courseName:'วิชาทดสอบ',section:'001',rawScore:'5/20',score30:10,scoreMax:40,scoreNote:''};
  await flow([{...base,studentId:'9999999999001',studentName:'นายทดสอบ หนึ่ง'},{...base,studentId:'9999999999002',studentName:'นางสาวทดสอบ สอง',rawScore:'0/0',score30:0,scoreNote:'ขาดสอบ'},
    {...base,studentId:'9999999999003',studentName:'นายทดสอบ สาม',section:'002'}]);
  // Other semesters are untouched, bad input changes nothing.
  T.students.data.push(HEADERS.students.map(h=>({studentId:'9999999999009',courseCode:'0010102',section:'001',semester:'3/2568',newGrade:'A'})[h]??''));
  const before=JSON.stringify(T.students.data);
  for(const bad of [[[],sem],[[{studentId:'x'}],sem],[[{...base,studentId:'9999999999001',bracketGrade:'E'}],'']])
    assert.equal(ctx.importStudents(bad[0],bad[1],true).success,false);
  assert.equal(JSON.stringify(T.students.data),before);
  ctx.importStudents([{...base,studentId:'9999999999001',bracketGrade:'E'}],sem,true);
  assert.equal(rows('students').filter(s=>s.semester==='3/2568').length,1);
  // Existing sheets created before scoreMax/scoreNote existed
  reset();T.students=sheet([HEADERS.students.slice(0,16)]);
  ctx.importStudents([{...base,studentId:'9999999999001',bracketGrade:'E'},{...base,studentId:'9999999999001',bracketGrade:'E'}],sem,false);
  assert.equal(rows('students').length,1);assert.equal(T.students.data[0].length,18);
  // Exam outcome: same answer from the backend and the browser copy, whatever the file order
  const html=read('index.html');
  vm.runInContext(html.slice(html.indexOf('window.markExamResults ='),html.indexOf('const LocalDB = {')),ctx);
  const person=(n,extra)=>({...base,studentId:'999999999900'+n,studentName:'นายทดสอบ',bracketGrade:'E',...extra});
  const list=[person(1),person(2),person(3),person(4),person(5,{bracketGrade:'C'})];
  const exam=[person(1),person(2,{rawScore:'0/0',score30:0,scoreNote:'ขาดสอบ'}),person(4,{section:'009'})];
  const outcome=()=>{const r=ctx.getStudents({semester:sem}).data;
    const local=ctx.window.markExamResults(rows('students').map(s=>({...s,examScore:'',scoreNote:''})),rows('examScores'));
    assert.equal(Array.from(local,s=>s.examResult).join(),Array.from(r,s=>s.examResult).join());return Array.from(r,s=>s.examResult).join()};
  const want='scored,absent,not_registered,other_section,';
  reset();ctx.importStudents(list,sem,false);assert.equal(outcome(),'waiting,waiting,waiting,waiting,');
  ctx.importExamScores(exam,sem);assert.equal(outcome(),want);
  assert.equal(ctx.lookupStudent('9999999999004').data[0].examOtherSection,'009');
  assert.equal(ctx.lookupStudent('9999999999003').data[0].examResult,'not_registered');
  assert(!T.students.data[0].includes('examResult'),'outcome is not stored');
  reset();ctx.importExamScores(exam,'3/2568');ctx.importStudents(list,sem,false);assert.equal(outcome(),'waiting,waiting,waiting,waiting,');
  reset();ctx.importExamScores(exam,sem);ctx.importStudents(list,sem,false);assert.equal(outcome(),want);
  const at=process.argv.indexOf('--files');
  if(at>0){
    const load=f=>Object.values(JSON.parse(fs.readFileSync(f,'utf8'))).flat();
    const off=await parseOfferings(file(load(process.argv[at+1]))),scores=await parseScores(file(load(process.argv[at+2])));
    await flow(scores);
    const orphan=scores.filter(s=>!off.map[s.courseCode+'_'+s.section]);
    console.log('Real workbooks: scores',scores.length,'| without a teacher',orphan.length,'in',new Set(orphan.map(s=>s.courseCode+s.section)).size,'sections');
  }
  console.log('PASS: import order, names, statuses, kept grades, logged removals, exam outcomes, invalid input');
})().catch(e=>{console.error(e);process.exitCode=1});
