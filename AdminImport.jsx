// Admin Import - 3 tabs: students / scores / course offerings

const AdminImport = ({ user }) => {
  const [tab, setTab] = React.useState('offerings'); // 'offerings' | 'students' | 'scores'
  const [preview, setPreview] = React.useState(null);
  const [loading, setLoading] = React.useState(false);
  const [importing, setImporting] = React.useState(false);
  const [semester, setSemester] = React.useState('');
  const [clearExisting, setClearExisting] = React.useState(false);
  const [courseTeachers, setCourseTeachers] = React.useState({});
  const [courseNames, setCourseNames] = React.useState({}); // courseKey -> courseName
  const [step, setStep] = React.useState(1);
  const [importResult, setImportResult] = React.useState(null);
  const [offeringsCount, setOfferingsCount] = React.useState({}); // semester -> count
  const [confirmClear, setConfirmClear] = React.useState(false);
  const toast = useToast();
  const fileRef = React.useRef();

  // Load summary of available offerings per semester (for badges)
  const loadOfferingsCount = React.useCallback(async () => {
    const res = await window.API.getCourseOfferings();
    const all = res.data || {};
    const counts = {};
    Object.entries(all).forEach(([sem, map]) => { counts[sem] = Object.keys(map).length; });
    setOfferingsCount(counts);
  }, []);
  React.useEffect(() => { loadOfferingsCount(); }, [loadOfferingsCount]);

  // ── Parse "Course Offerings" Excel ───────────────────────────
  // Block format:
  //   Row 0: "[TeacherID] [Name]" (numeric or C-prefixed ID)
  //   Row 1: ["#", "รหัสวิชา", "ชื่อวิชา", "SEC", "ประเภท"]
  //   Row 2+: data
  const parseOfferingsFile = async (file) => {
    const XLSX = window.XLSX;
    const ab = await file.arrayBuffer();
    const wb = XLSX.read(new Uint8Array(ab), { type: 'array' });
    const teachers = []; // {teacherId, teacherName, courses: [{courseCode, courseName, section, type}]}
    const seen = new Set();

    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      const isHeader = row => ['#','รหัสวิชา','ชื่อวิชา','SEC','ประเภท'].every((v,i) =>
        String(row?.[i] ?? '').trim().toUpperCase() === v);
      let current = null;
      for (let i=0; i<rows.length; i++) {
        const row = rows[i], col0 = String(row[0] ?? '').trim();
        if (isHeader(rows[i+1])) {
          const m = col0.match(/^(\d{1,7}|C\d{6})\s+(.+)$/i);
          if (!m || row.slice(1).some(v=>String(v ?? '').trim())) throw Error('หัวกลุ่มอาจารย์ไม่ถูกต้อง: แถว ' + (i+1));
          const id = /^\d+$/.test(m[1]) ? m[1].padStart(7,'0') : m[1].toUpperCase();
          if (seen.has(id)) throw Error('รหัสอาจารย์ซ้ำในไฟล์: ' + id);
          seen.add(id);
          current = { teacherId: id, teacherName: m[2].trim(), courses: [] };
          teachers.push(current);
          i++;
          continue;
        }
        if (isHeader(row) || /^(?:\d{1,7}|[A-Za-z]\d+)\s+\S/.test(col0))
          throw Error('หัวกลุ่มอาจารย์ไม่ครบ: แถว ' + (i+1));
        if (/^\d+$/.test(col0)) {
          const code = String(row[1] ?? '').trim(), sec = String(row[3] ?? '').trim();
          const courseName = String(row[2] ?? '').trim();
          if (!current || !/^\d{1,7}$/.test(code) || !/^\d{1,3}$/.test(sec) || !courseName)
            throw Error('แถวรายวิชาอ่านไม่ได้: แถว ' + (i+1));
          current.courses.push({courseCode:code.padStart(7,'0'), courseName, section:sec.padStart(3,'0'), type:String(row[4] ?? '').trim()});
        }
      }
    }
    if (!teachers.length || teachers.some(t=>!t.courses.length)) throw Error('ไม่พบข้อมูลรายวิชาครบทุกกลุ่มอาจารย์');
    // Build flat map: (courseCode_section) → { courseName, teacher, teacherId, type }
    const map = {};
    teachers.forEach(t => t.courses.forEach(c => {
      const key = c.courseCode + '_' + c.section;
      // Multi-teacher: append names
      const teacherName = t.teacherName.replace(/^อาจารย์\s*/, 'อ.');
      if (map[key]) {
        if (!map[key].teacher.split(', ').includes(teacherName)) map[key].teacher = map[key].teacher + ', ' + teacherName;
        map[key].teacherIds = [...new Set([...(map[key].teacherIds || []), String(t.teacherId)])];
      } else {
        map[key] = { courseCode: c.courseCode, section: c.section, courseName: c.courseName, teacher: teacherName, teacherId: t.teacherId, teacherIds: [String(t.teacherId)], type: c.type };
      }
    }));
    return { teachers, map };
  };

  // ── Shared checks before importing ──────────────────────────
  const sectionKey = (r) => String(r.courseCode ?? '').replace(/\D/g,'').padStart(7,'0') + '_' + String(r.section ?? '').replace(/\D/g,'').padStart(3,'0');
  const personKey = (r) => String(r.studentId) + '_' + sectionKey(r);
  const loaded = (res) => { if (!res || !res.success) throw Error(res?.error || 'โหลดข้อมูลเดิมไม่สำเร็จ'); return res.data || {}; };

  // ── Parse students_i.xlsx ───────────────────────────────────
  const parseStudentsFile = async (file) => {
    const XLSX = window.XLSX;
    const ab = await file.arrayBuffer();
    const wb = XLSX.read(new Uint8Array(ab), { type: 'array' });
    const allStudents = [];
    const courseMap = {};

    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      let nameCol = 6; // documented layout; a header row overrides it
      for (const row of rows) {
        const headerCol = row.findIndex(c => /^ชื่อ(?!วิชา|รายวิชา|อาจารย์|ผู้สอน)/.test(String(c).trim()));
        if (headerCol >= 0 && !/\d{10,15}/.test(String(row[1]))) nameCol = headerCol;
        const col1 = row[1];
        if (/^\d{10,15}$/.test(String(col1 || '').trim())) {
          const studentId   = String(col1).trim();
          const courseRaw   = String(row[2] || '');
          const courseCode  = courseRaw.padStart(7, '0');
          const section     = String(row[3] || '').padStart(3, '0');
          const bracketGrade = String(row[5] || '').trim().toUpperCase();
          if (!bracketGrade) continue;
          const courseKey = courseCode + '_' + section;
          if (!courseMap[courseKey]) courseMap[courseKey] = { courseCode, section };
          const nameText = String(row[nameCol] ?? '').trim().replace(/\s+/g, ' ');
          allStudents.push({
            studentId, studentName: /[ก-๙A-Za-z]{2,}/.test(nameText) && !/\d/.test(nameText) ? nameText : '',
            courseCode, courseName: '', section, teacher: '',
            bracketGrade,
            cause: bracketGrade === 'E' ? 'ขาดสอบ' : 'ส่งงานไม่ครบ',
            status: 'รอดำเนินการ',
          });
        }
      }
    }
    const seen = new Set();
    const unique = allStudents.filter(s => {
      const key = s.studentId + '_' + s.courseCode + '_' + s.section;
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
    return { students: unique, courses: Object.values(courseMap) };
  };

  // ── Parse exam_scores.xlsx ──────────────────────────────────
  const parseScoresFile = async (file) => {
    const XLSX = window.XLSX;
    const ab = await file.arrayBuffer();
    const wb = XLSX.read(new Uint8Array(ab), { type: 'array' });
    const allScores = [];

    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      let currentCode = '', currentName = '', currentSection = '';
      let score30Col = -1, scoreMax, noteCol;

      for (const row of rows) {
        const col0 = String(row[0] || '');
        if (col0.includes('มหาวิทยาลัย') || col0.includes('ภาคการศึกษา')) {
          const lines = col0.split('\n');
          for (const line of lines) {
            const mm = line.match(/^(\d{7})\s+(.+?)\s+sec\s+(\d+)/i);
            if (mm) { currentCode = mm[1]; currentName = mm[2].trim(); currentSection = String(Number(mm[3])).padStart(3,'0'); }
          }
          score30Col = -1; continue;
        }
        const m2 = col0.match(/^(\d{7})\s+(.+?)\s+sec\s+(\d+)/i);
        if (m2) { currentCode = m2[1]; currentName = m2[2].trim(); currentSection = String(Number(m2[3])).padStart(3,'0'); score30Col = -1; continue; }
        const header = /^\s*คะแนน\s*\(\s*(\d+)\s*\)\s*$/;
        const scoreColumn = row.findIndex(c => header.test(String(c)));
        if (col0 === 'ลำดับ' || scoreColumn >= 0) {
          score30Col = scoreColumn;
          scoreMax = scoreColumn < 0 ? null : Number(header.exec(row[scoreColumn])[1]);
          noteCol = row.findIndex(c => String(c).trim() === 'หมายเหตุ');
          continue;
        }
        const col1 = row[1];
        if (/^\d{10,15}$/.test(String(col1 || '').trim()) && currentCode && currentSection) {
          const studentId   = String(col1).trim();
          const studentName = String(row[2] || '').trim();
          let rawScore = '', score30 = 0;
          for (let ci = 3; ci < row.length; ci++) {
            if (/^\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?$/.test(String(row[ci] || '').trim())) {
              rawScore = String(row[ci]).trim().replace(/\s+/g, ''); break;
            }
          }
          if (score30Col < 0 || !String(row[score30Col] ?? '').trim()) throw Error('ไม่พบคะแนนหรือคะแนนเต็ม: ' + currentCode + ' หมู่ ' + currentSection);
          {
            const parsed = Number(row[score30Col]);
            if (!Number.isFinite(parsed) || parsed < 0 || parsed > scoreMax) throw Error('คะแนนไม่อยู่ในช่วงที่กำหนด: ' + currentCode);
            score30 = parsed;
          }
          allScores.push({ studentId, studentName, courseCode: currentCode, courseName: currentName, section: currentSection, rawScore, score30, scoreMax, scoreNote: String(row[noteCol] || '').trim() });
        }
      }
    }
    return allScores;
  };

  // ── File select handler ─────────────────────────────────────
  const handleFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLoading(true); setPreview(null); setStep(1);
    try {
      if (tab === 'offerings') {
        if (!/^[1-3]\/\d{4}$/.test(semester)) throw Error('กรอกภาคการศึกษาก่อนเลือกไฟล์');
        const { teachers, map } = await parseOfferingsFile(file);
        setPreview({ teachers, map, semester });
      } else if (tab === 'students') {
        if (!/^[1-3]\/\d{4}$/.test(semester)) throw Error('กรอกภาคการศึกษาก่อนเลือกไฟล์');
        const { students, courses } = await parseStudentsFile(file);
        if (!students.length) throw Error('ไม่พบรายชื่อนักศึกษา');
        const inFile = new Set(students.map(personKey));
        const toRemove = Object.values(loaded(await window.API.getStudents({ semester }))).filter(s => !inFile.has(personKey(s)));
        // Auto-fill from master table (course offerings for selected semester)
        const offRes = await window.API.getCourseOfferings(semester);
        const offerings = offRes.data || {};
        // Fallback: section teachers memory
        const memRes = await window.API.getSectionTeachers();
        const memory = memRes.data || {};

        const teacherMap = {}, nameMap = {};
        let matchedFromOff = 0, matchedFromMem = 0;
        courses.forEach(c => {
          const key = c.courseCode + '_' + c.section;
          if (offerings[key]) {
            teacherMap[key] = offerings[key].teacher || '';
            nameMap[key]    = offerings[key].courseName || '';
            matchedFromOff++;
          } else if (memory[key]) {
            teacherMap[key] = memory[key];
            nameMap[key]    = '';
            matchedFromMem++;
          } else {
            teacherMap[key] = '';
            nameMap[key]    = '';
          }
        });
        setCourseTeachers(teacherMap);
        setCourseNames(nameMap);
        setPreview({ students, courses, matchedFromOff, matchedFromMem, toRemove,
          examRows: window.markExamResults(students.map(s => ({ ...s, semester })), Object.values(loaded(await window.API.getExamScores({ semester })))) });

        const total = courses.length;
        if (matchedFromOff > 0 || matchedFromMem > 0) {
          toast(`Matching สำเร็จ ${matchedFromOff + matchedFromMem}/${total} รายวิชา ✨`, 'info');
        }
        if (matchedFromOff === 0 && offeringsCount[semester] === undefined) {
          toast(`💡 ยังไม่มีข้อมูลรายวิชาเปิดสอนสำหรับภาค ${semester} — แนะนำให้ Import ก่อน`, 'warning');
        }
      } else if (tab === 'scores') {
        if (!/^[1-3]\/\d{4}$/.test(semester)) throw Error('กรอกภาคการศึกษาก่อนเลือกไฟล์');
        const fileSem = file.name.match(/(?:^|[^0-9])([1-3])[-_](25\d{2})(?!\d)/);
        if (fileSem && semester !== fileSem[1]+'/'+fileSem[2]) throw Error('ภาคที่เลือกไม่ตรงกับชื่อไฟล์');
        const scores = await parseScoresFile(file);
        if (!scores.length) throw Error('ไม่พบรายการคะแนน');
        const offerings = loaded(await window.API.getCourseOfferings(semester));
        const listRows = Object.values(loaded(await window.API.getStudents({ semester })));
        const listed = new Set(listRows.map(personKey));
        // Preview the outcome as it will be after this import (new scores win over old ones)
        const allScores = [...Object.values(loaded(await window.API.getExamScores({ semester }))), ...scores.map(s => ({ ...s, semester }))];
        const examRows = window.markExamResults(listRows.map(s => ({ ...s, examScore:'', scoreNote:'' })), allScores);
        const missing = {};
        scores.forEach(s => {
          const key = sectionKey(s), off = offerings[key];
          if (off && (off.teacherIds?.length || off.teacherId)) return;
          (missing[key] ||= { courseCode:s.courseCode, courseName:s.courseName, section:s.section, count:0 }).count++;
        });
        setPreview({ scores, semester, examRows, noTeacher: Object.values(missing), notListed: scores.filter(s => !listed.has(personKey(s))) });
      }
      setStep(2);
    } catch (err) {
      console.error(err);
      toast('ไม่สามารถอ่านไฟล์ได้: ' + err.message, 'error');
    }
    setLoading(false);
    e.target.value = '';
  };

  // ── Import handler ──────────────────────────────────────────
  const requestImport = () => {
    if (tab === 'students' && clearExisting && preview.toRemove.length) setConfirmClear(true);
    else doImport();
  };
  const doImport = async () => {
    setConfirmClear(false);
    if (!/^[1-3]\/\d{4}$/.test(semester.trim())) {
      toast('รูปแบบภาคการศึกษาต้องเป็น เช่น 1/2569', 'error');
      return;
    }
    setImporting(true);
    try {
      let res;
      if (tab === 'offerings') {
        if (preview.semester !== semester) throw Error('ภาคการศึกษาเปลี่ยน กรุณาเลือกไฟล์ใหม่');
        res = await window.API.importCourseOfferings(preview.semester, preview.map, preview.teachers);
        if (res.success) await loadOfferingsCount();
      } else if (tab === 'students') {
        const students = preview.students.map(s => {
          const key = s.courseCode + '_' + s.section;
          return { ...s, teacher: courseTeachers[key] || '', courseName: courseNames[key] || '' };
        });
        res = await window.API.importStudents(students, semester, clearExisting);
        if (!res.success) throw Error(res.error || 'นำเข้ารายชื่อไม่สำเร็จ');
        // 🔄 Always re-sync teacher/courseName from offerings after student import
        const syncAfter = await window.API.applyCourseOfferings(semester);
        res.synced = syncAfter.updated || 0;
        // Save mapping for future use
        await window.API.saveSectionTeachers(courseTeachers);
      } else {
        if (preview.semester !== semester) throw Error('ภาคการศึกษาเปลี่ยน กรุณาเลือกไฟล์ใหม่');
        res = await window.API.importExamScores(preview.scores, preview.semester);
      }
      if (res.success) {
        setImportResult(res);
        setStep(3);
        toast(`นำเข้าสำเร็จ ${res.imported} รายการ ✅`, 'success');
      } else toast(res.error || 'เกิดข้อผิดพลาด', 'error');
    } catch (err) { console.error(err); toast('เกิดข้อผิดพลาดในการนำเข้า: ' + err.message, 'error'); }
    setImporting(false);
  };

  const reset = () => { setPreview(null); setStep(1); setImportResult(null); if(fileRef.current) fileRef.current.value=''; };

  // ── Tab button ──────────────────────────────────────────────
  const btnTab = (id, label, badge) => (
    <button onClick={()=>{setTab(id);reset();}} style={{
      padding:'9px 18px', borderRadius:8, border:'none', fontFamily:'Sarabun', fontSize:14,
      cursor:'pointer', fontWeight: tab===id?700:500,
      background: tab===id?'#0d2c6b':'#f3f4f6', color: tab===id?'#fff':'var(--text)',
      display:'inline-flex', alignItems:'center', gap:8,
    }}>
      {label}
      {badge !== undefined && badge !== null && (
        <span style={{ background: tab===id ? 'rgba(255,255,255,.2)' : '#0d2c6b', color: tab===id ? '#fff' : '#fff', padding:'1px 8px', borderRadius:10, fontSize:11, fontWeight:600 }}>{badge}</span>
      )}
    </button>
  );

  return (
    <div style={{ padding:'28px 28px' }}>
      <div style={{ fontSize:20, fontWeight:700, color:'var(--text)', marginBottom:6 }}>📥 นำเข้าข้อมูล</div>
      <div style={{ fontSize:14, color:'var(--text-muted)', marginBottom:24 }}>นำเข้าข้อมูลจากไฟล์ Excel — แนะนำให้ Import "รายวิชาเปิดสอน" ก่อน เพื่อให้ระบบ matching ข้อมูลนักศึกษาอัตโนมัติ</div>

      {/* Tabs */}
      <div style={{ display:'flex', gap:8, marginBottom:24, flexWrap:'wrap' }}>
        {btnTab('offerings', '📚 รายวิชาเปิดสอน', offeringsCount[semester])}
        {btnTab('students',  '📋 รายชื่อนักศึกษาที่ติด I')}
        {btnTab('scores',    '📊 คะแนนสอบปลายภาครอบ 2')}
      </div>

      {/* Step 1: Upload */}
      {step === 1 && (
        <Card style={{ padding:32 }}>
          {(tab === 'students' || tab === 'offerings' || tab === 'scores') && (
            <div style={{ marginBottom:20, display:'flex', gap:16, flexWrap:'wrap', alignItems:'flex-end' }}>
              <div>
                <label style={{ fontSize:13, fontWeight:600, color:'var(--text)', display:'block', marginBottom:6 }}>
                  ภาคการศึกษา {tab === 'scores' && <span style={{color:'#dc2626'}}>*</span>}
                </label>
                <input value={semester} onChange={e=>setSemester(e.target.value.trim())} placeholder="เช่น 1/2569" inputMode="numeric"
                  style={{ padding:'9px 14px', borderRadius:8, border:'1px solid var(--border)', fontSize:14, fontFamily:'Sarabun', background:'var(--surface)', width:130 }} />
              </div>
              {tab === 'students' && (
                <label style={{ display:'flex', alignItems:'center', gap:8, fontSize:14, cursor:'pointer', paddingBottom:9 }}>
                  <input type="checkbox" checked={clearExisting} onChange={e=>setClearExisting(e.target.checked)} style={{ accentColor:'#dc2626' }} />
                  <span style={{ color:'#dc2626', fontWeight:600 }}>ลบรายชื่อภาค {semester} ที่ไม่มีในไฟล์ใหม่ (เกรดและสถานะของคนที่ยังอยู่ในไฟล์ไม่หาย)</span>
                </label>
              )}
              {tab === 'students' && (
                <div style={{ marginLeft:'auto', fontSize:13, color: offeringsCount[semester] ? '#16a34a' : '#dc2626', alignSelf:'center', paddingBottom:9 }}>
                  {offeringsCount[semester]
                    ? `✓ มีข้อมูลรายวิชาเปิดสอน ${offeringsCount[semester]} รายวิชาแล้ว`
                    : `⚠️ ยังไม่มีรายวิชาเปิดสอนสำหรับ ${semester}`}
                </div>
              )}
              {tab === 'scores' && (
                <div style={{ marginLeft:'auto', fontSize:12, color:'#92400e', background:'#fffbeb', border:'1px solid #fde68a', padding:'7px 14px', borderRadius:8, alignSelf:'center' }}>
                  🔴 ต้องระบุภาคเรียนของคะแนนผลสอบ
                </div>
              )}
            </div>
          )}
          <div style={{ border:'2px dashed #d1d5db', borderRadius:12, padding:'48px 32px', textAlign:'center', cursor:'pointer', transition:'all .15s' }}
            onClick={()=>fileRef.current?.click()}
            onMouseEnter={e=>e.currentTarget.style.borderColor='#0d2c6b'}
            onMouseLeave={e=>e.currentTarget.style.borderColor='var(--text-dim)'}>
            <div style={{ fontSize:48, marginBottom:12 }}>📂</div>
            <div style={{ fontSize:16, fontWeight:600, color:'var(--text)', marginBottom:6 }}>คลิกเพื่อเลือกไฟล์ Excel</div>
            <div style={{ fontSize:13, color:'var(--text-dim)' }}>รองรับ .xlsx, .xls เท่านั้น</div>
            {loading && <div style={{ marginTop:16, color:'#0d2c6b', fontWeight:600 }}>กำลังอ่านไฟล์...</div>}
          </div>
          <input ref={fileRef} type="file" accept=".xlsx,.xls" onChange={handleFile} style={{ display:'none' }} />

          {/* Format hint */}
          <div style={{ marginTop:20, background:'var(--surface-3)', borderRadius:10, padding:'14px 18px' }}>
            <div style={{ fontSize:13, fontWeight:600, color:'#0d2c6b', marginBottom:6 }}>
              {tab === 'offerings' && '📚 รูปแบบไฟล์ (รายวิชาเปิดสอน)'}
              {tab === 'students'  && '📋 รูปแบบไฟล์ (รายชื่อนักศึกษาที่ติด I)'}
              {tab === 'scores'    && '📊 รูปแบบไฟล์ (คะแนนจาก IT)'}
            </div>
            <div style={{ fontSize:12, color:'var(--text-muted)', lineHeight:1.8 }}>
              {tab === 'offerings' && 'แต่ละบล็อก: บรรทัดบนสุดเป็น "[รหัสอาจารย์] อาจารย์[ชื่อ]" ตามด้วยตาราง # | รหัสวิชา | ชื่อวิชา | SEC | ประเภท'}
              {tab === 'students'  && 'คอลัมน์: ลำดับ | รหัสนักศึกษา | รหัสวิชา | หมู่เรียน | เกรด(I) | เกรดวงเล็บ | ชื่อ-สกุล'}
              {tab === 'scores'    && 'รูปแบบรายงานจาก IT: หัวกลุ่ม "รหัสวิชา ชื่อวิชา sec XXX" ตามด้วยตาราง: ลำดับ | รหัส | ชื่อ-สกุล | คะแนน/เต็ม | ... | คะแนน(เต็มตามรายวิชา)'}
            </div>
          </div>
        </Card>
      )}

      {/* Step 2: Preview */}
      {step === 2 && preview && (
        <div>
          {/* ── OFFERINGS Preview ── */}
          {tab === 'offerings' && (
            <>
              <Card style={{ padding:'18px 22px', marginBottom:18 }}>
                <div style={{ fontWeight:700, color:'var(--text)', marginBottom:6 }}>
                  ✅ พบ {preview.teachers.length} อาจารย์ • {Object.keys(preview.map).length} รายวิชา (รหัส+หมู่)
                </div>
                <div style={{ fontSize:13, color:'var(--text-muted)' }}>
                  ระบบจะบันทึกข้อมูลนี้เป็น Master Table สำหรับภาค <strong>{semester}</strong> เพื่อใช้ matching กับข้อมูลนักศึกษาที่ติด I ในภายหลัง
                </div>
                {offeringsCount[semester] > 0 && (
                  <div style={{ marginTop:10, background:'#fffbeb', border:'1px solid #fde68a', borderRadius:8, padding:'8px 14px', fontSize:12, color:'#92400e' }}>
                    ⚠️ ภาค {semester} มีข้อมูลอยู่แล้ว {offeringsCount[semester]} รายวิชา — การนำเข้าครั้งนี้จะ <strong>เพิ่มทับ</strong> ข้อมูลใหม่ (ของเดิมที่ไม่ทับจะยังอยู่)
                  </div>
                )}
              </Card>
              <Card style={{ overflow:'hidden', marginBottom:18 }}>
                <div style={{ padding:'12px 18px', borderBottom:'1px solid var(--border-soft)', fontSize:13, fontWeight:600, color:'var(--text)' }}>รายการที่จะนำเข้า</div>
                <div style={{ maxHeight:420, overflowY:'auto' }}>
                  <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
                    <thead><tr style={{background:'var(--surface-2)',position:'sticky',top:0}}>
                      {['รหัสวิชา','หมู่','ชื่อวิชา','อาจารย์','ประเภท'].map(h=>(
                        <th key={h} style={{ padding:'9px 14px', textAlign:'left', fontSize:11, fontWeight:600, color:'var(--text-muted)', borderBottom:'1px solid var(--border)' }}>{h}</th>
                      ))}
                    </tr></thead>
                    <tbody>
                      {Object.values(preview.map).map((c,i)=>(
                        <tr key={i} style={{borderBottom:'1px solid var(--border-soft)'}}>
                          <td style={{padding:'7px 14px',fontFamily:'monospace',fontSize:12}}>{c.courseCode}</td>
                          <td style={{padding:'7px 14px'}}>{c.section}</td>
                          <td style={{padding:'7px 14px'}}>{c.courseName}</td>
                          <td style={{padding:'7px 14px',color:'#0d2c6b',fontWeight:500}}>{c.teacher}</td>
                          <td style={{padding:'7px 14px',fontSize:11,color:'var(--text-dim)'}}>{c.type}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
            </>
          )}

          {/* ── STUDENTS Preview ── */}
          {tab === 'students' && (
            <>
              <Card style={{ padding:'18px 22px', marginBottom:18 }}>
                <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:14, flexWrap:'wrap', gap:8 }}>
                  <div>
                    <div style={{ fontWeight:700, color:'var(--text)' }}>✅ พบข้อมูล {preview.students.length} รายการ ใน {preview.courses.length} รายวิชา</div>
                    <div style={{ fontSize:12, color:'var(--text-muted)', marginTop:3 }}>
                      ✨ Matching จากรายวิชาเปิดสอน: <strong style={{color:'#16a34a'}}>{preview.matchedFromOff||0}</strong>
                      {preview.matchedFromMem > 0 && <> • จากการนำเข้าครั้งก่อน: <strong style={{color:'#7c3aed'}}>{preview.matchedFromMem}</strong></>}
                      {(preview.courses.length - (preview.matchedFromOff||0) - (preview.matchedFromMem||0) > 0) && <> • ยังไม่ matching: <strong style={{color:'#dc2626'}}>{preview.courses.length - (preview.matchedFromOff||0) - (preview.matchedFromMem||0)}</strong></>}
                    </div>
                  </div>
                </div>
                <div style={{ maxHeight:300, overflowY:'auto', display:'flex', flexDirection:'column', gap:8 }}>
                  {preview.courses.map(c => {
                    const key = c.courseCode + '_' + c.section;
                    const hasTeacher = !!courseTeachers[key];
                    const hasName = !!courseNames[key];
                    return (
                      <div key={key} style={{ display:'flex', alignItems:'center', gap:10, padding:'8px 12px', background: hasTeacher ? '#f0fdf4' : '#fef2f2', border: `1px solid ${hasTeacher ? '#bbf7d0' : '#fecaca'}`, borderRadius:8, flexWrap:'wrap' }}>
                        <span style={{ fontFamily:'monospace', fontSize:12, color:'var(--text)', minWidth:90 }}>{c.courseCode} • {c.section}</span>
                        {hasName ? (
                          <span style={{ fontSize:12, color:'var(--text)', flex:1, minWidth:160 }}>{courseNames[key]}</span>
                        ) : (
                          <input
                            value={courseNames[key] || ''}
                            onChange={e=>setCourseNames(p=>({...p, [key]: e.target.value}))}
                            placeholder="ชื่อวิชา"
                            style={{ padding:'5px 8px', border:'1px solid #fca5a5', borderRadius:6, fontSize:12, fontFamily:'Sarabun', flex:1, minWidth:160, outline:'none' }}
                          />
                        )}
                        <input
                          value={courseTeachers[key] || ''}
                          onChange={e=>setCourseTeachers(p=>({...p,[key]:e.target.value}))}
                          placeholder="ชื่ออาจารย์"
                          style={{
                            padding:'5px 10px', borderRadius:6,
                            border: hasTeacher ? '1px solid #86efac' : '1px solid #fca5a5',
                            background:'var(--surface)',
                            fontSize:12, fontFamily:'Sarabun', width:220, outline:'none'
                          }}
                        />
                        <span style={{ fontSize:11, color:'var(--text-dim)', whiteSpace:'nowrap' }}>
                          {preview.students.filter(s=>s.courseCode===c.courseCode&&s.section===c.section).length} คน
                        </span>
                      </div>
                    );
                  })}
                </div>
                {(preview.matchedFromOff||0) < preview.courses.length && (
                  <div style={{ marginTop:14, padding:'10px 14px', background:'#fffbeb', border:'1px solid #fde68a', borderRadius:8, fontSize:12, color:'#92400e' }}>
                    💡 รายวิชาที่ขึ้นสีแดงคือยังไม่มีในระบบ — กรอกชื่อวิชา/อาจารย์เอง หรือกลับไป Import "รายวิชาเปิดสอน" ก่อน
                  </div>
                )}
              </Card>
            </>
          )}

          {tab !== 'offerings' && preview.examRows?.length > 0 && <ExamSummary rows={preview.examRows} />}

          {tab === 'students' && clearExisting && preview.toRemove.length > 0 && (
            <div style={{ marginBottom:18, padding:'12px 16px', background:'#fef2f2', border:'1px solid #fecaca', borderRadius:8, fontSize:14, color:'#991b1b' }}>
              จะลบ <strong>{preview.toRemove.length}</strong> รายการของภาค {semester} ที่ไม่มีในไฟล์นี้ ในจำนวนนี้มีเกรดใหม่แล้ว <strong>{preview.toRemove.filter(s=>s.newGrade).length}</strong> รายการ
            </div>
          )}

          {tab === 'scores' && preview.noTeacher?.length > 0 && (
            <div style={{ marginBottom:18, padding:'14px 18px', background:'#fef2f2', border:'1px solid #fecaca', borderRadius:8, fontSize:14, color:'#991b1b', lineHeight:1.8 }}>
              <strong>⚠️ คะแนน {preview.noTeacher.reduce((n,c)=>n+c.count,0)} รายการยังไม่มีอาจารย์คนใดเห็น</strong> เพราะหมู่เหล่านี้ไม่มีในรายวิชาเปิดสอนภาค {semester}
              <ul style={{ margin:'6px 0', paddingLeft:22 }}>
                {preview.noTeacher.map(c => <li key={sectionKey(c)}>{c.courseCode} {c.courseName} หมู่ {c.section} ({c.count} คน)</li>)}
              </ul>
              นำเข้าคะแนนต่อได้ เมื่อเพิ่มหมู่เหล่านี้ในรายวิชาเปิดสอนแล้ว อาจารย์จะเห็นคะแนนทันที
            </div>
          )}
          {tab === 'scores' && preview.notListed?.length > 0 && (
            <div style={{ marginBottom:18, padding:'12px 16px', background:'#fffbeb', border:'1px solid #fde68a', borderRadius:8, fontSize:14, color:'#92400e' }}>
              มีคะแนน <strong>{preview.notListed.length}</strong> รายการที่ไม่อยู่ในรายชื่อติด I ภาค {semester} อาจารย์ยังเห็นคะแนนได้ และระบบจะเติมคะแนนให้เองเมื่อนำเข้ารายชื่อภายหลัง
            </div>
          )}

          {/* ── SCORES Preview ── */}
          {tab === 'scores' && preview.scores && (
            <Card style={{ overflow:'hidden', marginBottom:18 }}>
              <div style={{ padding:'14px 18px', borderBottom:'1px solid var(--border-soft)', fontWeight:700, color:'var(--text)', display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:8 }}>
                <span>✅ พบคะแนนสอบ {preview.scores.length} รายการ</span>
                <span style={{ fontSize:12, color:'#0d2c6b', background:'#eff6ff', padding:'4px 12px', borderRadius:20, fontWeight:600 }}>ภาค {semester}</span>
              </div>
              <div style={{ overflowX:'auto' }}>
                <table style={{ width:'100%', borderCollapse:'collapse', fontSize:13 }}>
                  <thead><tr style={{background:'var(--surface-2)'}}>
                    {['รหัสนักศึกษา','ชื่อ-สกุล','รหัสวิชา','หมู่','คะแนนดิบ','คะแนนที่ได้/เต็ม'].map(h=>(
                      <th key={h} style={{ padding:'9px 14px', textAlign:'left', fontSize:11, fontWeight:600, color:'var(--text-muted)', borderBottom:'1px solid var(--border)' }}>{h}</th>
                    ))}
                  </tr></thead>
                  <tbody>
                    {preview.scores.slice(0,12).map((s,i)=>(
                      <tr key={i} style={{borderBottom:'1px solid var(--border-soft)'}}>
                        <td style={{padding:'8px 14px',fontFamily:'monospace',fontSize:12}}>{s.studentId}</td>
                        <td style={{padding:'8px 14px',fontWeight:500}}>{s.studentName}</td>
                        <td style={{padding:'8px 14px',fontFamily:'monospace',fontSize:12}}>{s.courseCode}</td>
                        <td style={{padding:'8px 14px'}}>{s.section}</td>
                        <td style={{padding:'8px 14px',color:'#0284c7',fontWeight:600}}>{s.rawScore||'—'}</td>
                        <td style={{padding:'8px 14px',color:'#16a34a',fontWeight:600}}>{window.formatExamScore(s)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {preview.scores.length > 12 && <div style={{ padding:'10px 14px', fontSize:12, color:'var(--text-dim)' }}>... และอีก {preview.scores.length - 12} รายการ</div>}
              </div>
            </Card>
          )}

          <div style={{ display:'flex', gap:12, justifyContent:'flex-end' }}>
            <button onClick={reset} style={{ padding:'10px 22px', borderRadius:8, border:'1px solid var(--border)', background:'var(--surface)', cursor:'pointer', fontFamily:'Sarabun', fontSize:14 }}>← เริ่มใหม่</button>
            <button onClick={requestImport} disabled={importing} style={{ padding:'10px 24px', borderRadius:8, border:'none', background: importing?'var(--text-dim)':'#0d2c6b', color:'#fff', cursor:importing?'not-allowed':'pointer', fontFamily:'Sarabun', fontSize:14, fontWeight:700 }}>
              {importing ? 'กำลังนำเข้า...' : (
                tab === 'offerings' ? `บันทึก ${Object.keys(preview.map||{}).length} รายวิชา (ภาค ${semester})` :
                tab === 'students'  ? `นำเข้า ${preview.students?.length||0} รายการ` :
                `นำเข้า ${preview.scores?.length||0} รายการ`
              )}
            </button>
          </div>
        </div>
      )}

      {/* Step 3: Done */}
      {step === 3 && importResult && (
        <Card style={{ padding:40, textAlign:'center' }}>
          <div style={{ fontSize:64, marginBottom:16 }}>✅</div>
          <div style={{ fontSize:22, fontWeight:700, color:'#16a34a', marginBottom:8 }}>นำเข้าสำเร็จ!</div>
          <div style={{ fontSize:15, color:'var(--text-muted)', marginBottom:24 }}>
            {tab === 'offerings' ? `บันทึกรายวิชาเปิดสอนภาค ${semester}` : 'นำเข้าข้อมูล'} ทั้งหมด <strong>{importResult.imported}</strong> รายการเรียบร้อย
          </div>
          {tab === 'students' && (
            <div style={{ marginBottom:20, fontSize:14, color:'var(--text-muted)' }}>
              เพิ่มใหม่ {importResult.created || 0} • อัปเดต {importResult.updated || 0} • ลบ {importResult.removed || 0} • ข้าม {importResult.skipped || 0}
            </div>
          )}
          {tab === 'scores' && (
            <div style={{ marginBottom:20, fontSize:14, lineHeight:1.9, color:'var(--text-muted)' }}>
              <div>ตรงกับรายชื่อติด I <strong>{importResult.matched}</strong> รายการ • ไม่พบในรายชื่อ <strong>{importResult.unmatched}</strong> รายการ</div>
              {importResult.advanced > 0 && <div>เปลี่ยนสถานะเป็น "รออาจารย์แก้เกรด" ให้แล้ว <strong>{importResult.advanced}</strong> รายการ</div>}
              {preview?.noTeacher?.length > 0 && <div style={{ color:'#dc2626', fontWeight:600 }}>ยังไม่มีอาจารย์ผู้สอน: {preview.noTeacher.map(c => c.courseCode + ' หมู่ ' + c.section).join(', ')}</div>}
            </div>
          )}
          {tab === 'offerings' && (
            <div style={{ marginBottom:20, display:'flex', flexDirection:'column', gap:8 }}>
              <div style={{ fontSize:13, color:'#7c3aed' }}>
                💡 ตอนนี้สามารถนำเข้า "รายชื่อนักศึกษาที่ติด I" และระบบจะ matching ข้อมูลให้อัตโนมัติ
              </div>
              {(importResult.created > 0 || importResult.updatedAccounts > 0) && (
                <div style={{ padding:'10px 14px', background:'#f0fdf4', border:'1px solid #bbf7d0', borderRadius:8, fontSize:13, color:'#16a34a' }}>
                  👤 เพิ่มบัญชีอาจารย์ใหม่ <strong>{importResult.created}</strong> บัญชี (ต้องตั้งรหัสผ่านก่อนเข้าใช้)
                  {importResult.updatedAccounts > 0 && <> • อัปเดตบัญชีเดิม <strong>{importResult.updatedAccounts}</strong> บัญชี</>}
                </div>
              )}
              {importResult.accountConflicts > 0 && (
                <div style={{color:'#92400e',fontSize:13}}>ข้าม {importResult.accountConflicts} รหัสที่บัญชีซ้ำหรือบทบาทไม่ตรง โดยไม่ได้เปลี่ยนบัญชีเหล่านั้น</div>
              )}
              {importResult.synced > 0 && (
                <div style={{ padding:'8px 14px', background:'#f0fdf4', border:'1px solid #bbf7d0', borderRadius:8, fontSize:12, color:'#16a34a' }}>
                  🔄 อัปเดตข้อมูลนักศึกษาเดิม <strong>{importResult.synced}</strong> รายการให้ตรงกับข้อมูลใหม่แล้ว
                </div>
              )}
            </div>
          )}
          {tab !== 'offerings' && preview?.examRows?.length > 0 && <ExamSummary rows={preview.examRows} />}
          <button onClick={reset} style={{ padding:'10px 28px', borderRadius:8, border:'none', background:'#0d2c6b', color:'#fff', cursor:'pointer', fontFamily:'Sarabun', fontSize:14, fontWeight:700 }}>นำเข้าไฟล์อื่น</button>
        </Card>
      )}
      <ConfirmDialog open={confirmClear} danger title={`ลบ ${preview?.toRemove?.length || 0} รายการ?`}
        message={`รายการของภาค ${semester} ที่ไม่มีในไฟล์ใหม่จะถูกลบ รวมเกรดใหม่ที่บันทึกไว้ ${preview?.toRemove?.filter(s=>s.newGrade).length || 0} รายการ ข้อมูลที่ลบจะถูกจดไว้ในประวัติการแก้ไข`}
        onConfirm={doImport} onCancel={()=>setConfirmClear(false)} />
    </div>
  );
};

Object.assign(window, { AdminImport });
