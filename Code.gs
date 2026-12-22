// ===============================================================
// ระบบติดตามการแก้ไขเกรด I — Google Apps Script Backend
// เวอร์ชัน 2.0 (อัปเดตครบทุกฟีเจอร์)
//
// วิธีใช้:
// 1. วางโค้ดทั้งหมดนี้ใน Google Apps Script Editor
// 2. แก้ SPREADSHEET_ID ด้านล่าง
// 3. รัน setupSpreadsheet() ครั้งเดียว
// 4. Deploy → New Deployment → Web App → Anyone → Copy URL
// 5. วาง URL ใน ระบบ → ตั้งค่าระบบ → Google Apps Script URL
// ===============================================================

const SPREADSHEET_ID = 'REPLACE_WITH_YOUR_SPREADSHEET_ID';

// ======== Sheet definitions ========
const SHEET_HEADERS = {
  students: [
    'studentId','studentName','courseCode','courseName','section',
    'teacher','semester','bracketGrade','cause','examScore',
    'examScoreOutOf30','status','newGrade','statusUpdatedAt','statusUpdatedBy','notes','scoreMax','scoreNote'
  ],
  examScores: [
    'studentId','studentName','courseCode','courseName','section',
    'rawScore','score30','semester','importedAt','scoreMax','scoreNote'
  ],
  users: ['username','password','role','displayName','courseAccess'],
  log:   ['timestamp','action','studentId','studentName','courseCode','section','semester','field','oldValue','newValue','updatedBy'],
  // courseOfferings and sectionTeachers stored as JSON in PropertiesService (faster)
};

// ======== Helpers ========
function ss() { return SpreadsheetApp.openById(SPREADSHEET_ID); }

function getSheet(name) {
  const spreadsheet = ss();
  let sheet = spreadsheet.getSheetByName(name);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(name);
    const headers = SHEET_HEADERS[name];
    if (headers) sheet.appendRow(headers);
    if (name === 'users') {
      const initialPassword = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
      sheet.appendRow(['admin',hashPassword(initialPassword),'admin','ผู้ดูแลระบบ (GE)','']);
      Logger.log('Initial Admin password (change after first login): ' + initialPassword);
    }
  }
  return sheet;
}

function sheetToObjects(sheet) {
  const data = sheet.getDataRange().getValues();
  if (data.length <= 1) return [];
  const headers = data[0];
  return data.slice(1).map(row => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = row[i] === '' ? '' : row[i]; });
    return obj;
  });
}

function jsonOut(data) {
  return ContentService
    .createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

function normCourseGAS(v) {
  const digits = String(v == null ? '' : v).replace(/\D/g, '');
  return digits ? digits.padStart(7, '0') : '';
}

function normSectionGAS(v) {
  const digits = String(v == null ? '' : v).replace(/\D/g, '');
  return digits ? digits.padStart(3, '0') : '';
}

function recordKeyGAS(studentId, courseCode, section, semester) {
  return [normSemGAS(semester), String(studentId || '').trim(), normCourseGAS(courseCode), normSectionGAS(section)].join('|');
}

function hashPassword(password, salt) {
  const actualSalt = salt || Utilities.getUuid().replace(/-/g, '');
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    actualSalt + ':' + String(password),
    Utilities.Charset.UTF_8
  );
  const hash = bytes.map(function(b) { return ('0' + ((b < 0 ? b + 256 : b).toString(16))).slice(-2); }).join('');
  return 'sha256$' + actualSalt + '$' + hash;
}

function verifyPassword(password, stored) {
  const value = String(stored || '');
  if (!value || typeof password !== 'string' || !password) return false;
  if (value.indexOf('sha256$') !== 0) return value === String(password);
  const parts = value.split('$');
  return parts.length === 3 && hashPassword(password, parts[1]) === value;
}

function createSession(user) {
  const token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  const session = {
    username: String(user.username),
    role: String(user.role),
    displayName: String(user.displayName || user.username),
    courseAccess: user.courseAccess || []
  };
  CacheService.getScriptCache().put('session_' + token, JSON.stringify(session), 21600);
  return { token: token, session: session };
}

function getSession(token) {
  if (!token) return null;
  const raw = CacheService.getScriptCache().get('session_' + String(token));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (err) { return null; }
}

function requireSession(token, roles) {
  const session = getSession(token);
  if (!session) throw new Error('UNAUTHORIZED');
  if (roles && roles.length && roles.indexOf(session.role) < 0) throw new Error('FORBIDDEN');
  return session;
}

function deleteSession(token) {
  if (token) CacheService.getScriptCache().remove('session_' + String(token));
  return { success: true };
}

function withWriteLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function addLog(action, studentId, studentName, courseCode, section, semester, field, oldVal, newVal, by) {
  getSheet('log').appendRow([
    new Date().toISOString(), action, String(studentId), String(studentName||''),
    String(courseCode||''), String(section||''), String(semester||''),
    String(field), String(oldVal), String(newVal), by || '-'
  ]);
}

// Write many audit rows in one call; keep semester as text ("1/2569" is not a date).
function addLogs(rows) {
  if (!rows.length) return;
  const sheet = getSheet('log'), start = sheet.getLastRow() + 1;
  sheet.getRange(start, SHEET_HEADERS.log.indexOf('semester') + 1, rows.length, 1).setNumberFormat('@');
  sheet.getRange(start, 1, rows.length, SHEET_HEADERS.log.length).setValues(rows);
}

function getLogs(p) {
  const sheet = getSheet('log');
  const data = sheet.getDataRange().getValues();
  if (data.length <= 1) return { success: true, data: [] };
  let rows = data.slice(1).map(r => ({
    timestamp: r[0], action: r[1], studentId: r[2], studentName: r[3],
    courseCode: r[4], section: r[5], semester: r[6],
    field: r[7], from: r[8], to: r[9], by: r[10]
  })).reverse();
  if (p.studentId) rows = rows.filter(l => String(l.studentId) === String(p.studentId));
  if (p.semester)  rows = rows.filter(l => String(l.semester) === p.semester);
  if (p.action)    rows = rows.filter(l => l.action === p.action);
  return { success: true, data: rows };
}

function clearLogs() {
  const sheet = getSheet('log');
  if (sheet.getLastRow() > 1) sheet.deleteRows(2, sheet.getLastRow() - 1);
  return { success: true };
}

// ======== System Settings (key-value sheet) ========
function getSettingsSheet() {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  let sheet = ss.getSheetByName('settings');
  if (!sheet) {
    sheet = ss.insertSheet('settings');
    sheet.appendRow(['key', 'value']);
  }
  return sheet;
}

function getSettings() {
  const data = getSettingsSheet().getDataRange().getValues();
  const out = {};
  for (var i = 1; i < data.length; i++) {
    var v = data[i][1];
    if (v === 'true') v = true; else if (v === 'false') v = false;
    out[data[i][0]] = v;
  }
  return { success: true, data: out };
}

function updateSettings(patch) {
  const sheet = getSettingsSheet();
  const data = sheet.getDataRange().getValues();
  Object.keys(patch || {}).forEach(function (key) {
    var val = String(patch[key]);
    var found = false;
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][0]) === key) { sheet.getRange(i + 1, 2).setValue(val); found = true; break; }
    }
    if (!found) sheet.appendRow([key, val]);
  });
  return { success: true };
}

// PropertiesService: keep existing JSON readable, but split large course
// catalogues into compressed chunks below the per-value storage limit.
function courseChunkInfo(value) {
  return /^courseChunksV1:([a-f0-9]+):(\d+)$/.exec(value || '');
}
function courseChunkKey(generation, index) {
  return 'courseOfferings_chunk_' + generation + '_' + index;
}
function getProp(key) {
  const props = PropertiesService.getScriptProperties();
  const v = props.getProperty(key);
  if (key === 'courseOfferings' && courseChunkInfo(v)) {
    // Read the current manifest and its data together.
    const snapshot = props.getProperties();
    const current = snapshot[key], manifest = courseChunkInfo(current);
    if (!manifest) return current ? JSON.parse(current) : null;
    const chunks = [];
    for (let i=0;i<Number(manifest[2]);i++) {
      const chunk = snapshot[courseChunkKey(manifest[1],i)];
      if (!chunk) throw new Error('Missing course offering data chunk');
      chunks.push(chunk);
    }
    const blob = Utilities.newBlob(Utilities.base64Decode(chunks.join('')), 'application/x-gzip');
    return JSON.parse(Utilities.ungzip(blob).getDataAsString('UTF-8'));
  }
  return v ? JSON.parse(v) : null;
}
function setProp(key, val) {
  const props = PropertiesService.getScriptProperties();
  const json = JSON.stringify(val);
  if (key !== 'courseOfferings') { props.setProperty(key,json); return; }
  const old = courseChunkInfo(props.getProperty(key));
  const generation = Utilities.getUuid().replace(/-/g,'');
  const compressed = Utilities.base64Encode(Utilities.gzip(Utilities.newBlob(json,'application/json')).getBytes());
  const all = compressed.match(/.{1,8000}/g);
  const chunks = {};
  all.forEach((value,index)=>{chunks[courseChunkKey(generation,index)] = value;});
  try {
    props.setProperties(chunks);
    props.setProperty(key, 'courseChunksV1:' + generation + ':' + all.length);
  } catch (err) {
    Object.keys(chunks).forEach(chunk=>{try { props.deleteProperty(chunk); } catch (_) {}});
    throw err;
  }
  if (old) for (let i=0;i<Number(old[2]);i++) {
    try { props.deleteProperty(courseChunkKey(old[1],i)); } catch (_) {}
  }
}

// ======== Auth ========
// Flexible column helper — tries multiple names for the same field
function uCol(u) {
  var args = Array.prototype.slice.call(arguments, 1);
  for (var i = 0; i < args.length; i++) {
    if (u[args[i]] !== undefined && u[args[i]] !== '') return u[args[i]];
  }
  return '';
}

function teacherUsername(value) {
  const name = String(value == null ? '' : value).trim();
  if (/^\d{1,7}$/.test(name)) return name.padStart(7, '0');
  return /^C\d{6}$/i.test(name) ? name.toUpperCase() : name;
}

function isTeacherUsername(name) { return /^(?:\d{7}|C\d{6})$/.test(name); }

function userColumns(headers) {
  const find = (...names) => names.map(name => headers.indexOf(name)).find(index => index >= 0) ?? -1;
  return { username: find('username'), password: find('password'), role: find('role'),
    displayName: find('displayName', 'ชื่อ', 'name'), courseAccess: find('courseAccess', 'active', 'courses') };
}

function matchingUserRows(data, cols, username, reservingTeacherId) {
  const name = String(username == null ? '' : username).trim();
  const matches = [];
  if (!name || cols.username < 0 || cols.role < 0) return matches;
  for (let i = 1; i < data.length; i++) {
    const stored = String(data[i][cols.username]).trim();
    if (stored === name || ((reservingTeacherId || data[i][cols.role] === 'teacher') && teacherUsername(stored) === teacherUsername(name))) matches.push(i);
  }
  return matches;
}

function writeUsername(sheet, row, column, username) {
  const cell = sheet.getRange(row, column);
  cell.setNumberFormat('@');
  cell.setValue(username);
}

function doLogin(username, password) {
  const loginCache = CacheService.getScriptCache();
  const attemptKey = 'login_fail_' + teacherUsername(username).toLowerCase();
  const failedAttempts = Number(loginCache.get(attemptKey) || 0);
  if (failedAttempts >= 5) return { success:false, error:'ลองเข้าสู่ระบบหลายครั้งเกินไป กรุณารอ 15 นาที' };
  const sheet = getSheet('users');
  const data = sheet.getDataRange().getValues();
  const headers = data[0] || [];
  const passwordCol = headers.indexOf('password');
  let user = null, userRow = -1;
  const matches = matchingUserRows(data, userColumns(headers), username);
  if (matches.length === 1 && passwordCol >= 0 && verifyPassword(password, data[matches[0]][passwordCol])) {
    const i = matches[0];
    user = {};
    headers.forEach((h, ci) => { user[h] = data[i][ci]; });
    userRow = i + 1;
  }
  if (!user) {
    loginCache.put(attemptKey, String(failedAttempts + 1), 900);
    return { success: false, error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' };
  }
  loginCache.remove(attemptKey);
  // Transparently migrate legacy plain-text passwords after a valid login.
  if (String(user.password || '').indexOf('sha256$') !== 0) {
    sheet.getRange(userRow, passwordCol + 1).setValue(hashPassword(password));
  }
  const accountName = user.role === 'teacher' ? teacherUsername(user.username) : String(user.username);
  const displayName = uCol(user, 'displayName', 'ชื่อ', 'name') || accountName;
  const courseAccessRaw = uCol(user, 'courseAccess', 'active', 'courses');
  const access = courseAccessRaw ? String(courseAccessRaw).split(',').map(function(s){return s.trim();}).filter(Boolean) : [];
  const created = createSession({ username: accountName, role: user.role, displayName: displayName, courseAccess: access });
  return {
    success: true, token: created.token, username: accountName,
    role: user.role, displayName: displayName, courseAccess: access
  };
}

// ======== Students ========
function offeringTeacherIds(offering) {
  if (!offering) return [];
  if (Array.isArray(offering.teacherIds)) return offering.teacherIds.map(String);
  return offering.teacherId ? [String(offering.teacherId)] : [];
}

function teacherOfferingKeys(username, semester) {
  const all = getProp('courseOfferings') || {};
  const semesters = semester ? [semester] : Object.keys(all);
  const keys = {};
  semesters.forEach(function(sem) {
    Object.keys(all[sem] || {}).forEach(function(key) {
      if (offeringTeacherIds(all[sem][key]).indexOf(String(username)) >= 0) {
        keys[normSemGAS(sem) + '|' + key] = true;
      }
    });
  });
  return keys;
}

// Adds the round-2 exam outcome to each record (calculated on read, never stored):
// scored | absent | other_section | not_registered | waiting | ''
function markExamResults(list) {
  if (!list.length) return list;
  const byKey = {}, byCourse = {}, imported = {};
  sheetToObjects(getSheet('examScores')).forEach(function(e) {
    const sem = normSemGAS(e.semester);
    imported[sem] = true;
    byKey[recordKeyGAS(e.studentId, e.courseCode, e.section, sem)] = e;
    byCourse[recordKeyGAS(e.studentId, e.courseCode, '', sem)] = e;
  });
  return list.map(function(s) {
    const row = Object.assign({}, s), sem = normSemGAS(s.semester);
    const exam = byKey[recordKeyGAS(s.studentId, s.courseCode, s.section, sem)];
    if (exam && !row.examScore) {
      row.examScore = exam.rawScore; row.examScoreOutOf30 = exam.score30;
      row.scoreMax = exam.scoreMax; row.scoreNote = exam.scoreNote;
    }
    const other = byCourse[recordKeyGAS(s.studentId, s.courseCode, '', sem)];
    row.examResult = '';
    if (row.scoreNote === 'ขาดสอบ') row.examResult = 'absent';
    else if (row.examScore) row.examResult = 'scored';
    else if (other) { row.examResult = 'other_section'; row.examOtherSection = normSectionGAS(other.section); }
    else if (row.cause === 'ขาดสอบ') row.examResult = imported[sem] ? 'not_registered' : 'waiting';
    return row;
  });
}

function getStudents(params, session) {
  let list = sheetToObjects(getSheet('students'));
  if (params.studentId)    list = list.filter(s => String(s.studentId)  === String(params.studentId));
  if (params.courseCode)   list = list.filter(s => s.courseCode  === params.courseCode);
  if (params.status)       list = list.filter(s => s.status      === params.status);
  if (params.cause)        list = list.filter(s => s.cause       === params.cause);
  if (params.teacher)      list = list.filter(s => s.teacher     === params.teacher);
  if (params.semester)     list = list.filter(s => normSemGAS(s.semester) === params.semester);
  if (params.courseAccess) {
    const acc = String(params.courseAccess).split(',').map(s=>s.trim()).filter(Boolean);
    if (acc.length) list = list.filter(s => acc.includes(s.courseCode));
  }
  if (session && session.role === 'teacher') {
    const allowed = teacherOfferingKeys(session.username, params.semester);
    list = list.filter(function(s) {
      const key = normSemGAS(s.semester) + '|' + normCourseGAS(s.courseCode) + '_' + normSectionGAS(s.section);
      return !!allowed[key];
    });
  }
  return { success: true, data: markExamResults(list) };
}

function lookupStudent(studentId) {
  if (!/^\d{10,15}$/.test(String(studentId || '').trim())) {
    return { success: false, error: 'รหัสนักศึกษาไม่ถูกต้อง', data: [] };
  }
  const safeFields = ['studentId','courseCode','courseName','section','teacher','semester','bracketGrade','cause','examScore','examScoreOutOf30','scoreMax','scoreNote','examResult','examOtherSection','status','newGrade'];
  const rows = getStudents({ studentId: String(studentId).trim() }, null).data;
  return { success: true, data: rows.map(function(row) {
    const out = {};
    safeFields.forEach(function(k) { out[k] = row[k] === undefined ? '' : row[k]; });
    return out;
  }) };
}

function updateStatus(payload) {
  const allowedStatuses = ['รอดำเนินการ','ส่งงานแล้ว','รออาจารย์แก้เกรด','เสร็จสิ้น','ส่งงานทะเบียนแล้ว'];
  const allowedGrades = ['A','B+','B','C+','C','D+','D','E'];
  if (!payload.semester) return { success:false, error:'ไม่พบภาคการศึกษาของรายการ' };
  if (allowedStatuses.indexOf(payload.status) < 0) return { success:false, error:'สถานะไม่ถูกต้อง' };
  if (payload.newGrade !== undefined && payload.newGrade !== '' && allowedGrades.indexOf(String(payload.newGrade)) < 0) {
    return { success:false, error:'เกรดใหม่ไม่ถูกต้อง' };
  }
  const sheet = getSheet('students');
  const data  = sheet.getDataRange().getValues();
  const h     = data[0];
  const col   = name => h.indexOf(name);

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][col('studentId')]) === String(payload.studentId) &&
        normCourseGAS(data[i][col('courseCode')]) === normCourseGAS(payload.courseCode) &&
        normSectionGAS(data[i][col('section')]) === normSectionGAS(payload.section) &&
        normSemGAS(data[i][col('semester')]) === normSemGAS(payload.semester)) {

      const oldStatus = data[i][col('status')];
      const oldGrade  = col('newGrade') > -1 ? data[i][col('newGrade')] : '';
      const sName     = col('studentName') > -1 ? data[i][col('studentName')] : '';
      const sem       = col('semester') > -1 ? data[i][col('semester')] : '';
      const r = i + 1;
      sheet.getRange(r, col('status')+1).setValue(payload.status);
      sheet.getRange(r, col('statusUpdatedAt')+1).setValue(new Date().toISOString());
      sheet.getRange(r, col('statusUpdatedBy')+1).setValue(payload.by || 'Admin');
      if (payload.notes       !== undefined) sheet.getRange(r, col('notes')+1).setValue(payload.notes);
      if (payload.examScore   !== undefined) sheet.getRange(r, col('examScore')+1).setValue(payload.examScore);
      if (payload.examScoreOutOf30 !== undefined) sheet.getRange(r, col('examScoreOutOf30')+1).setValue(payload.examScoreOutOf30);
      if (payload.newGrade    !== undefined) sheet.getRange(r, col('newGrade')+1).setValue(payload.newGrade);
      if (payload.status && payload.status !== oldStatus)
        addLog('เปลี่ยนสถานะ', payload.studentId, sName, payload.courseCode, payload.section, sem, 'สถานะ', oldStatus, payload.status, payload.by);
      if (payload.newGrade !== undefined && payload.newGrade !== oldGrade)
        addLog('แก้ไขเกรด', payload.studentId, sName, payload.courseCode, payload.section, sem, 'เกรดใหม่', oldGrade, payload.newGrade, payload.by);
      return { success: true };
    }
  }
  return { success: false, error: 'ไม่พบข้อมูลนักศึกษา' };
}

const STATUS_PENDING = 'รอดำเนินการ', STATUS_WAIT_GRADE = 'รออาจารย์แก้เกรด';

// A real score means the record is ready for the teacher. Absent students and
// records that are already further along keep their current status.
function statusWithScore(status, scoreNote) {
  const current = status || STATUS_PENDING;
  return current === STATUS_PENDING && scoreNote !== 'ขาดสอบ' ? STATUS_WAIT_GRADE : current;
}

function importStudents(students, semester, clearExisting, by) {
  const targetSemester = normSemGAS(semester);
  if (!/^[1-3]\/\d{4}$/.test(targetSemester)) return { success: false, error: 'กรุณาระบุภาคการศึกษา' };
  const incoming = new Map();
  let created = 0, updated = 0, skipped = 0, removed = 0;
  (students || []).forEach(function(s) {
    const record = {
      studentId: String(s.studentId || '').trim(), studentName: String(s.studentName || '').trim(),
      courseCode: normCourseGAS(s.courseCode), courseName: s.courseName || '',
      section: normSectionGAS(s.section), teacher: s.teacher || '',
      bracketGrade: String(s.bracketGrade || '').trim().toUpperCase()
    };
    const key = recordKeyGAS(record.studentId, record.courseCode, record.section, targetSemester);
    if (!record.studentId || !record.courseCode || !record.section || !record.bracketGrade || incoming.has(key)) { skipped++; return; }
    record.cause = record.bracketGrade === 'E' ? 'ขาดสอบ' : 'ส่งงานไม่ครบ';
    incoming.set(key, record);
  });
  // Never let an empty or unreadable file clear a semester.
  if (!incoming.size) return { success: false, error: 'ไม่พบรายชื่อที่นำเข้าได้ ไม่มีการเปลี่ยนแปลงข้อมูล' };

  const sheet = getSheet('students');
  const headers = ensureScoreColumns(sheet);
  const col = name => headers.indexOf(name);
  const now = new Date().toISOString(), logs = [];
  const rowKey = row => recordKeyGAS(row[col('studentId')], row[col('courseCode')], row[col('section')], row[col('semester')]);
  let current = sheet.getDataRange().getValues();

  // "Clear" removes only records of this semester that are missing from the new
  // file, so grades and statuses already recorded for the others are kept.
  if (clearExisting) {
    for (let i = current.length - 1; i >= 1; i--) {
      const row = current[i];
      if (normSemGAS(row[col('semester')]) !== targetSemester || incoming.has(rowKey(row))) continue;
      logs.push([now, 'ลบรายชื่อ', String(row[col('studentId')]), String(row[col('studentName')] || ''),
        normCourseGAS(row[col('courseCode')]), normSectionGAS(row[col('section')]), targetSemester,
        'สถานะ / เกรดใหม่', String(row[col('status')] || '-') + ' / ' + String(row[col('newGrade')] || '-'), 'ลบออก', by || 'Admin']);
      sheet.deleteRow(i + 1);
      removed++;
    }
    if (removed) current = sheet.getDataRange().getValues();
  }

  const existingByKey = {};
  for (let i = 1; i < current.length; i++) {
    const key = rowKey(current[i]);
    if (!existingByKey[key]) existingByKey[key] = i;
  }
  // Scores may have been imported before this list.
  const scoreByKey = {};
  sheetToObjects(getSheet('examScores')).forEach(function(e) {
    const key = recordKeyGAS(e.studentId, e.courseCode, e.section, e.semester);
    if (incoming.has(key)) scoreByKey[key] = e;
  });

  const rows = [];
  incoming.forEach(function(record, key) {
    const exam = scoreByKey[key], index = existingByKey[key];
    const old = index ? current[index] : null;
    const read = name => old && col(name) >= 0 ? old[col(name)] : '';
    const values = { bracketGrade: record.bracketGrade, cause: record.cause };
    // A blank in the file never erases a value we already have.
    const studentName = record.studentName || read('studentName') || (exam && exam.studentName) || '';
    if (studentName) values.studentName = studentName;
    if (record.courseName) values.courseName = record.courseName;
    if (record.teacher) values.teacher = record.teacher;
    if (exam && !read('examScore')) {
      values.examScore = exam.rawScore; values.examScoreOutOf30 = exam.score30;
      values.scoreMax = exam.scoreMax === undefined ? '' : exam.scoreMax;
      values.scoreNote = exam.scoreNote || '';
      values.status = statusWithScore(read('status'), values.scoreNote);
      if (old && values.status !== read('status')) {
        values.statusUpdatedAt = now; values.statusUpdatedBy = 'System';
        logs.push([now, 'เปลี่ยนสถานะ', record.studentId, studentName, record.courseCode, record.section,
          targetSemester, 'สถานะ', String(read('status') || '-'), values.status, 'System (นำเข้ารายชื่อ)']);
      }
    }
    if (old) {
      Object.keys(values).forEach(function(name) {
        if (col(name) < 0 || String(read(name)) === String(values[name])) return;
        const cell = sheet.getRange(index + 1, col(name) + 1);
        if (name === 'examScore' || name === 'scoreNote') cell.setNumberFormat('@');
        cell.setValue(values[name]);
      });
      updated++;
      return;
    }
    const row = Object.assign({ examScore: '', examScoreOutOf30: 0, status: STATUS_PENDING, newGrade: '', notes: '' },
      record, values, { semester: targetSemester, statusUpdatedAt: now, statusUpdatedBy: 'System' });
    rows.push(headers.map(name => row[name] === undefined ? '' : row[name]));
    created++;
  });
  if (rows.length > 0) {
    const startRow = sheet.getLastRow() + 1;
    // Plain text BEFORE writing: keeps leading zeros and stops "1/2569" or "5/20" becoming dates.
    ['studentId','courseCode','section','semester','examScore','scoreNote'].forEach(function(name) {
      if (col(name) >= 0) sheet.getRange(startRow, col(name) + 1, rows.length, 1).setNumberFormat('@');
    });
    sheet.getRange(startRow, 1, rows.length, headers.length).setValues(rows);
  }
  addLogs(logs);
  return { success: true, imported: created + updated, created: created, updated: updated, skipped: skipped, removed: removed };
}

// ======== Exam Scores ========
function ensureScoreColumns(sheet) {
  const headers = sheet.getDataRange().getValues()[0].slice();
  for (const field of ['scoreMax','scoreNote']) {
    if (headers.indexOf(field) < 0) {
      headers.push(field);
      sheet.getRange(1, headers.length).setValue(field);
    }
  }
  return headers;
}

function importExamScores(scores, semester) {
  const fail = error => ({ success:false, error });
  if (!/^[1-3]\/\d{4}$/.test(String(semester)) || !Array.isArray(scores) || !scores.length)
    return fail('กรุณาเลือกภาคการศึกษาและไฟล์คะแนน');
  const incoming = new Map();
  for (const s of scores) {
    if (!s || !/^\d{10,15}$/.test(String(s.studentId)) || !/^\d{1,7}$/.test(String(s.courseCode)) ||
        !/^\d{1,3}$/.test(String(s.section)) || !Number.isFinite(s.scoreMax) ||
        !Number.isFinite(s.score30) || s.score30 < 0 || s.score30 > s.scoreMax)
      return fail('ข้อมูลรหัสหรือคะแนนไม่ถูกต้อง ไม่มีการนำเข้า');
    const k = recordKeyGAS(s.studentId,s.courseCode,s.section,semester);
    if (incoming.has(k)) return fail('พบรายการซ้ำในไฟล์ ไม่มีการนำเข้า');
    incoming.set(k,s);
  }
  const exams = getSheet('examScores'), students = getSheet('students');
  function index(sheet, required) {
    const data = sheet.getDataRange().getValues(), h = data[0], positions = new Map();
    if (required.some(f=>!h.includes(f)) || new Set(h.filter(Boolean)).size !== h.filter(Boolean).length)
      return {error:'หัวคอลัมน์ในชีตไม่ครบหรือซ้ำ ไม่มีการนำเข้า'};
    for (let i=1;i<data.length;i++) {
      const read = f => data[i][h.indexOf(f)];
      const k = recordKeyGAS(read('studentId'),read('courseCode'),read('section'),read('semester'));
      if (!incoming.has(k)) continue;
      if (positions.has(k)) return {error:'พบหลายแถวในชีตสำหรับนักศึกษา วิชา หมู่ และภาคเดียวกัน ไม่มีการนำเข้า'};
      positions.set(k,i+1);
    }
    return {positions,data};
  }
  const e = index(exams,SHEET_HEADERS.examScores.filter(f=>!['scoreMax','scoreNote'].includes(f)));
  const st = index(students,['studentId','courseCode','section','semester','examScore','examScoreOutOf30']);
  if (e.error || st.error) return fail(e.error || st.error);
  const eh = ensureScoreColumns(exams), sh = ensureScoreColumns(students);
  const now = new Date().toISOString(), additions = [], examUpdates=[], studentUpdates=[], logs=[];
  let advanced = 0;
  for (const [k,s] of incoming) {
    const fields = {rawScore:String(s.rawScore || ''),score30:s.score30,scoreMax:s.scoreMax,
      scoreNote:String(s.scoreNote || ''),importedAt:now};
    if (e.positions.has(k)) examUpdates.push([e.positions.get(k),fields]);
    else {
      const record = {...fields, studentId:String(s.studentId), studentName:String(s.studentName||''),
        courseCode:normCourseGAS(s.courseCode), courseName:String(s.courseName||''),
        section:normSectionGAS(s.section), semester};
      additions.push(eh.map(f=>record[f] ?? ''));
    }
    if (st.positions.has(k)) {
      const rowNumber = st.positions.get(k);
      const read = f => st.data[rowNumber-1][sh.indexOf(f)] ?? '';
      const patch = {examScore:fields.rawScore, examScoreOutOf30:s.score30, scoreMax:s.scoreMax, scoreNote:fields.scoreNote};
      // Every patch carries the same fields because adjacent rows are written together.
      if (sh.includes('studentName')) patch.studentName = read('studentName') || String(s.studentName||'');
      if (['status','statusUpdatedAt','statusUpdatedBy'].every(f=>sh.includes(f))) {
        const before = read('status');
        patch.status = statusWithScore(before, fields.scoreNote);
        const changed = patch.status !== before;
        patch.statusUpdatedAt = changed ? now : read('statusUpdatedAt');
        patch.statusUpdatedBy = changed ? 'System' : read('statusUpdatedBy');
        if (changed && before !== '') logs.push([now,'เปลี่ยนสถานะ',String(s.studentId),String(patch.studentName||''),normCourseGAS(s.courseCode),
          normSectionGAS(s.section),semester,'สถานะ',String(before),patch.status,'System (นำเข้าคะแนน)']);
        if (changed && patch.status === STATUS_WAIT_GRADE) advanced++;
      }
      studentUpdates.push([rowNumber,patch]);
    }
  }
  // Batch adjacent matching rows per field. Never rewrite unrelated rows or custom columns.
  function writeFields(sheet,h,updates) {
    updates.sort((a,b)=>a[0]-b[0]);
    for(let i=0;i<updates.length;) {
      let end=i+1;
      while(end<updates.length && updates[end][0]===updates[end-1][0]+1) end++;
      const batch=updates.slice(i,end);
      for(const f of Object.keys(batch[0][1])) {
        const range=sheet.getRange(batch[0][0],h.indexOf(f)+1,batch.length,1);
        if (['rawScore','examScore','scoreNote'].includes(f)) range.setNumberFormat('@');
        range.setValues(batch.map(row=>[row[1][f]]));
      }
      i=end;
    }
  }
  if(additions.length) {
    const start=exams.getLastRow()+1;
    for(const f of ['studentId','studentName','courseCode','courseName','section','semester','rawScore','scoreNote'])
      exams.getRange(start,eh.indexOf(f)+1,additions.length,1).setNumberFormat('@');
    exams.getRange(start,1,additions.length,eh.length).setValues(additions);
  }
  writeFields(exams,eh,examUpdates);
  writeFields(students,sh,studentUpdates);
  addLogs(logs);
  return {success:true,imported:incoming.size,matched:studentUpdates.length,unmatched:incoming.size-studentUpdates.length,
    created:additions.length,updated:examUpdates.length,skipped:0,advanced};
}

function getExamScores(params, session) {
  let list = sheetToObjects(getSheet('examScores'));
  if (params.semester)   list = list.filter(s => normSemGAS(s.semester) === String(params.semester));
  if (params.courseCode) list = list.filter(s => s.courseCode === params.courseCode);
  if (params.courseName) {
    const q = String(params.courseName).toLowerCase();
    list = list.filter(s => String(s.courseName || '').toLowerCase().includes(q));
  }
  if (params.section)    list = list.filter(s => s.section === params.section);
  if (params.courseAccess) {
    const acc = String(params.courseAccess).split(',').map(s=>s.trim()).filter(Boolean);
    if (acc.length) list = list.filter(s => acc.includes(s.courseCode));
  }
  if (session && session.role === 'teacher') {
    const allowed = teacherOfferingKeys(session.username, params.semester);
    list = list.filter(function(s) {
      const key = normSemGAS(s.semester) + '|' + normCourseGAS(s.courseCode) + '_' + normSectionGAS(s.section);
      return !!allowed[key];
    });
  }
  return { success: true, data: list };
}

// ======== Stats ========
function getStats(semester) {
  let students = sheetToObjects(getSheet('students'));
  if (semester) students = students.filter(s => normSemGAS(s.semester) === semester);
  const stats = { total: students.length, byStatus: {}, byCause: {}, byCourse: {} };
  students.forEach(s => {
    const st = s.status || 'รอดำเนินการ';
    stats.byStatus[st] = (stats.byStatus[st] || 0) + 1;
    stats.byCause[s.cause] = (stats.byCause[s.cause] || 0) + 1;
    const key = s.courseCode + '_' + s.section;
    if (!stats.byCourse[key]) {
      stats.byCourse[key] = {
        courseCode: s.courseCode, courseName: s.courseName,
        teacher: s.teacher, section: s.section, total: 0, done: 0
      };
    }
    stats.byCourse[key].total++;
    if (st === 'เสร็จสิ้น') stats.byCourse[key].done++;
  });
  return { success: true, data: stats };
}

// ======== Course Offerings ========
function getCourseOfferings(semester, session) {
  const all = getProp('courseOfferings') || {};
  if (!session || session.role === 'admin') return { success: true, data: semester ? (all[semester] || {}) : all };
  const filterMap = function(map) {
    const out = {};
    Object.keys(map || {}).forEach(function(key) {
      if (offeringTeacherIds(map[key]).indexOf(String(session.username)) >= 0) out[key] = map[key];
    });
    return out;
  };
  if (semester) return { success: true, data: filterMap(all[semester] || {}) };
  const filtered = {};
  Object.keys(all).forEach(function(sem) { filtered[sem] = filterMap(all[sem]); });
  return { success: true, data: filtered };
}

function saveCourseOfferings(semester, map) {
  const all = getProp('courseOfferings') || {};
  all[semester] = Object.assign({}, all[semester] || {}, map);
  setProp('courseOfferings', all);
  return { success: true, count: Object.keys(map).length };
}

function clearCourseOfferings(semester) {
  const all = getProp('courseOfferings') || {};
  delete all[semester];
  setProp('courseOfferings', all);
  return { success: true };
}

function applyCourseOfferings(semester, map) {
  const offerings = map || (getProp('courseOfferings') || {})[semester] || {};
  const sheet     = getSheet('students');
  const data      = sheet.getDataRange().getValues();
  const h         = data[0];
  const col       = name => h.indexOf(name);
  let updated = 0;

  for (let i = 1; i < data.length; i++) {
    if (normSemGAS(data[i][col('semester')]) !== semester) continue;
    const key = normCourseGAS(data[i][col('courseCode')]) + '_' + normSectionGAS(data[i][col('section')]);
    const off = offerings[key];
    if (!off) continue;
    let changed = false;
    if (off.courseName && data[i][col('courseName')] !== off.courseName) {
      sheet.getRange(i+1, col('courseName')+1).setValue(off.courseName); changed = true;
    }
    if (off.teacher && data[i][col('teacher')] !== off.teacher) {
      sheet.getRange(i+1, col('teacher')+1).setValue(off.teacher); changed = true;
    }
    if (changed) updated++;
  }
  return { success: true, updated };
}

// ======== Section Teachers Memory ========
function getSectionTeachers() {
  return { success: true, data: getProp('sectionTeachers') || {} };
}

function saveSectionTeachers(map) {
  const current = getProp('sectionTeachers') || {};
  Object.entries(map || {}).forEach(([k, v]) => { if (v) current[k] = v; });
  setProp('sectionTeachers', current);
  return { success: true };
}

// ======== Users ========
function getUsers() {
  // Never return password hashes or legacy plain-text passwords to the browser.
  const users = sheetToObjects(getSheet('users'));
  return { success: true, data: users.map(function(u) {
    return {
      username:     u.role === 'teacher' ? teacherUsername(u.username) : String(u.username),
      hasPassword:  !!u.password,
      role:         u.role,
      displayName:  uCol(u, 'displayName', 'ชื่อ', 'name') || String(u.username),
      courseAccess: uCol(u, 'courseAccess', 'active', 'courses'),
    };
  }) };
}

function addUser(u) {
  const access = Array.isArray(u.courseAccess) ? u.courseAccess.join(',') : (u.courseAccess || '');
  const sheet = getSheet('users');
  const data = sheet.getDataRange().getValues();
  if (!u.username || !u.password || ['admin','teacher'].indexOf(String(u.role)) < 0) {
    return { success:false, error:'ข้อมูลผู้ใช้ไม่ครบหรือบทบาทไม่ถูกต้อง' };
  }
  const cols = userColumns(data[0]);
  if (cols.username !== 0 || cols.role !== 2) return { success:false, error:'หัวคอลัมน์ในชีต users ไม่ตรงกับรูปแบบที่รองรับ' };
  const username = u.role === 'teacher' ? teacherUsername(u.username) : String(u.username).trim();
  if (!username || (u.role === 'teacher' && !isTeacherUsername(username))) return { success:false, error:'รหัสอาจารย์ต้องเป็นตัวเลข 7 หลัก หรือ C ตามด้วยตัวเลข 6 หลัก' };
  if (matchingUserRows(data, cols, username, u.role === 'teacher').length) return { success:false, error:'ชื่อผู้ใช้นี้มีอยู่แล้ว' };
  sheet.appendRow([username, hashPassword(u.password), u.role, u.displayName, access]);
  writeUsername(sheet, sheet.getLastRow(), cols.username + 1, username);
  return { success: true };
}

function updateUser(username, patch) {
  const sheet = getSheet('users');
  const data  = sheet.getDataRange().getValues();
  const cols = userColumns(data[0]);
  if (!patch || Object.values(cols).some(index => index < 0)) {
    return { success:false, error:'ข้อมูลหรือหัวคอลัมน์ในชีต users ไม่ครบ' };
  }
  const matches = matchingUserRows(data, cols, username);
  if (matches.length !== 1) return { success:false, error: matches.length ? 'พบรหัสผู้ใช้ซ้ำ กรุณาตรวจสอบชีต users' : 'ไม่พบผู้ใช้' };
  const index = matches[0];
  const row = data[index];
  const role = patch.role ?? row[cols.role];
  const rawName = String(patch.username ?? row[cols.username]).trim();
  const name = role === 'teacher' ? teacherUsername(rawName) : rawName;
  if (!name || (patch.role !== undefined && role !== row[cols.role] && !['admin','teacher'].includes(role))) return { success:false, error:'ชื่อผู้ใช้หรือบทบาทไม่ถูกต้อง' };
  if (role === 'teacher' && !isTeacherUsername(name)) return { success:false, error:'รหัสอาจารย์ต้องเป็นตัวเลข 7 หลัก หรือ C ตามด้วยตัวเลข 6 หลัก' };
  if (matchingUserRows(data, cols, name, role === 'teacher').some(i => i !== index)) return { success:false, error:'ชื่อผู้ใช้ใหม่ซ้ำกับที่มีอยู่' };
  writeUsername(sheet, index + 1, cols.username + 1, name);
  const write = (key, value) => sheet.getRange(index + 1, cols[key] + 1).setValue(value);
  if (patch.password) write('password', hashPassword(patch.password));
  if (patch.role !== undefined) write('role', role);
  if (patch.displayName !== undefined) write('displayName', patch.displayName);
  if (patch.courseAccess !== undefined) write('courseAccess', Array.isArray(patch.courseAccess) ? patch.courseAccess.join(',') : (patch.courseAccess || ''));
  return { success:true };
}

function deleteUser(username) {
  const sheet = getSheet('users');
  const data  = sheet.getDataRange().getValues();
  const cols = userColumns(data[0]);
  const matches = matchingUserRows(data, cols, username);
  if (matches.length !== 1) return { success:false, error: matches.length ? 'พบรหัสผู้ใช้ซ้ำ' : 'ไม่พบผู้ใช้' };
  if (String(data[matches[0]][cols.username]) === 'admin') return { success:false, error:'ไม่สามารถลบ Admin หลักได้' };
  sheet.deleteRow(matches[0] + 1);
  return { success:true };
}

function upsertTeacherAccounts(teachers) {
  const sheet = getSheet('users');
  const data  = sheet.getDataRange().getValues();
  const cols = userColumns(data[0]);
  if (!validTeacherAccountColumns(cols)) return { success:false, error:'หัวคอลัมน์ในชีต users ไม่ตรงกับรูปแบบที่รองรับ' };
  let created = 0, updated = 0, conflicts = 0;

  teachers.forEach(t => {
    const id   = teacherUsername(t.teacherId);
    if (!isTeacherUsername(id)) return;
    const matches = matchingUserRows(data, cols, id, true);
    if (matches.length > 1 || (matches.length === 1 && data[matches[0]][cols.role] !== 'teacher')) { conflicts++; return; }
    const name = String(t.teacherName || id);
    const courseAccess = [...new Set((t.courses || []).map(c => c.courseCode))].join(',');
    let found = false;
    for (let i = 1; i < data.length; i++) {
      if (data[i][2] === 'teacher' && teacherUsername(data[i][0]) === id) {
        // Merge courseAccess (union)
        const existing = String(data[i][4] || '').split(',').filter(Boolean);
        const newCodes  = courseAccess.split(',').filter(Boolean);
        const merged    = [...new Set([...existing, ...newCodes])].join(',');
        sheet.getRange(i+1, 4).setValue(name);     // displayName
        const access = sheet.getRange(i+1, 5);
        access.setNumberFormat('@');
        access.setValue(merged);                 // courseAccess
        data[i][4] = merged;                        // keep in-memory copy in sync
        found = true; updated++; break;
      }
    }
    if (!found) {
      const rowNumber = sheet.getLastRow()+1;
      sheet.getRange(rowNumber,1).setNumberFormat('@');
      sheet.getRange(rowNumber,5).setNumberFormat('@');
      const newRow = [id, '', 'teacher', name, courseAccess];
      sheet.getRange(rowNumber,1,1,5).setValues([newRow]);
      data.push(newRow);
      created++;
    }
  });
  return { success: true, created, updated, conflicts };
}

function validTeacherAccountColumns(c) {
  return c.username === 0 && c.password === 1 && c.role === 2 && c.displayName === 3 && c.courseAccess === 4;
}

function importCourseOfferings(semester, teachers) {
  const invalid = error => ({success:false,error});
  if (!/^[1-3]\/\d{4}$/.test(String(semester)) || !Array.isArray(teachers) || !teachers.length)
    return invalid('กรุณาระบุภาคและข้อมูลรายวิชาที่เปิดสอน');
  const map = {}, seen = new Set();
  for (const t of teachers) {
    const id = teacherUsername(t && t.teacherId), name = String(t && t.teacherName || '').trim();
    if (!isTeacherUsername(id) || !name || seen.has(id) || !Array.isArray(t.courses) || !t.courses.length)
      return invalid('หัวกลุ่มอาจารย์ไม่ถูกต้องหรือรหัสซ้ำ');
    seen.add(id);
    for (const c of t.courses) {
      if (!c || !/^\d{7}$/.test(c.courseCode) || !/^\d{3}$/.test(c.section) || !String(c.courseName || '').trim())
        return invalid('ข้อมูลรหัสวิชาหรือหมู่เรียนไม่ถูกต้อง');
      const key = c.courseCode + '_' + c.section;
      const label = name.replace(/^อาจารย์\s*/, 'อ.');
      if (!map[key]) map[key] = {courseCode:c.courseCode,section:c.section,courseName:String(c.courseName).trim(),
        type:String(c.type || '').trim(),teacherId:id,teacherIds:[id],teacher:label};
      else if (!map[key].teacherIds.includes(id)) {
        map[key].teacherIds.push(id);
        if (!map[key].teacher.split(', ').includes(label)) map[key].teacher += ', ' + label;
      }
    }
  }
  if (!validTeacherAccountColumns(userColumns(getSheet('users').getDataRange().getValues()[0] || [])))
    return invalid('หัวคอลัมน์ในชีต users ไม่ตรงกับรูปแบบที่รองรับ');
  const sh = getSheet('students').getDataRange().getValues()[0] || [];
  if (['semester','courseCode','section','courseName','teacher'].some(f=>!sh.includes(f)))
    return invalid('หัวคอลัมน์ในชีต students ไม่ครบ');
  saveCourseOfferings(semester,map); // Replace only the imported class/section keys.
  const sync = applyCourseOfferings(semester,map);
  const accounts = upsertTeacherAccounts(teachers);
  return {success:true,imported:Object.keys(map).length,synced:sync.updated,created:accounts.created,
    updatedAccounts:accounts.updated,accountConflicts:accounts.conflicts};
}

// ======== HTTP Routing ========
function doGet(e) {
  return jsonOut({ success: true, service: 'Grade-I Tracking API', message: 'Use POST requests.' });
}

function doPost(e) {
  try {
    const p = JSON.parse(e.postData.contents);
    if (p.action === 'login') return jsonOut(doLogin(p.username, p.password));
    if (p.action === 'lookupStudent') return jsonOut(lookupStudent(p.studentId));
    if (p.action === 'logout') return jsonOut(deleteSession(p.token));

    const readSession = function() { return requireSession(p.token, ['admin','teacher']); };
    const adminSession = function() { return requireSession(p.token, ['admin']); };
    switch (p.action) {
      case 'getStudents':           return jsonOut(getStudents(p, readSession()));
      case 'getStats':              adminSession(); return jsonOut(getStats(p.semester));
      case 'getLogs':               adminSession(); return jsonOut(getLogs(p));
      case 'getSettings':           readSession(); return jsonOut(getSettings());
      case 'getUsers':              adminSession(); return jsonOut(getUsers());
      case 'getExamScores':         return jsonOut(getExamScores(p, readSession()));
      case 'getCourseOfferings':    return jsonOut(getCourseOfferings(p.semester, readSession()));
      case 'getSectionTeachers':    adminSession(); return jsonOut(getSectionTeachers());
      case 'updateStatus':          adminSession(); p.by = getSession(p.token).displayName; return jsonOut(withWriteLock(function(){ return updateStatus(p); }));
      case 'clearLogs':             adminSession(); return jsonOut(withWriteLock(clearLogs));
      case 'updateSettings':        adminSession(); return jsonOut(withWriteLock(function(){ return updateSettings(p.patch); }));
      case 'importStudents':        p.by = adminSession().displayName; return jsonOut(withWriteLock(function(){ return importStudents(p.students, p.semester, p.clearExisting, p.by); }));
      case 'importExamScores':      adminSession(); return jsonOut({success:false,error:'กรุณารีเฟรชหน้าเว็บก่อนนำเข้าคะแนน'});
      case 'upsertExamScoresV2':    adminSession(); return jsonOut(withWriteLock(function(){ return importExamScores(p.scores, p.semester); }));
      case 'addUser':               adminSession(); return jsonOut(withWriteLock(function(){ return addUser(p.user); }));
      case 'updateUser':            adminSession(); return jsonOut(withWriteLock(function(){ return updateUser(p.username, p.patch); }));
      case 'deleteUser':            adminSession(); return jsonOut(withWriteLock(function(){ return deleteUser(p.username); }));
      case 'upsertTeacherAccounts': adminSession(); return jsonOut(withWriteLock(function(){ return upsertTeacherAccounts(p.teachers); }));
      case 'saveCourseOfferings':   adminSession(); return jsonOut(withWriteLock(function(){ return saveCourseOfferings(p.semester, p.map); }));
      case 'importCourseOfferingsV2': adminSession(); return jsonOut(withWriteLock(function(){ return importCourseOfferings(p.semester, p.teachers); }));
      case 'clearCourseOfferings':  adminSession(); return jsonOut(withWriteLock(function(){ return clearCourseOfferings(p.semester); }));
      case 'applyCourseOfferings':  adminSession(); return jsonOut(withWriteLock(function(){ return applyCourseOfferings(p.semester); }));
      case 'saveSectionTeachers':   adminSession(); return jsonOut(withWriteLock(function(){ return saveSectionTeachers(p.map); }));
      default:                      return jsonOut({ success:false, error: 'Unknown action' });
    }
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    if (message === 'UNAUTHORIZED') return jsonOut({ success:false, error:'กรุณาเข้าสู่ระบบใหม่', code:'UNAUTHORIZED' });
    if (message === 'FORBIDDEN') return jsonOut({ success:false, error:'ไม่มีสิทธิ์ดำเนินการ', code:'FORBIDDEN' });
    console.error(err && err.stack ? err.stack : err);
    return jsonOut({ success:false, error:'เกิดข้อผิดพลาดภายในระบบ' });
  }
}

// ======== Semester repair (Sheets auto-converts "3/2568" to a date) ========
function normSemGAS(v) {
  if (v == null || v === '') return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    var m = Number(Utilities.formatDate(v, 'Asia/Bangkok', 'M'));
    var y = Number(Utilities.formatDate(v, 'Asia/Bangkok', 'yyyy'));
    return m + '/' + y;
  }
  var s = String(v);
  var mm = s.match(/^\d{4}-\d{2}-\d{2}T/);
  if (mm) {
    var d = new Date(s);
    if (!isNaN(d)) {
      var m2 = Number(Utilities.formatDate(d, 'Asia/Bangkok', 'M'));
      var y2 = Number(Utilities.formatDate(d, 'Asia/Bangkok', 'yyyy'));
      return m2 + '/' + y2;
    }
  }
  return s;
}

// Run this ONCE from the editor to fix already-corrupted semester cells
function repairSemesters() {
  ['students', 'examScores'].forEach(function (name) {
    var sheet = getSheet(name);
    var data = sheet.getDataRange().getValues();
    if (data.length <= 1) return;
    var ci = data[0].indexOf('semester');
    if (ci < 0) return;
    // Force the whole column to plain-text so it won't auto-convert again
    sheet.getRange(2, ci + 1, data.length - 1, 1).setNumberFormat('@');
    for (var i = 1; i < data.length; i++) {
      var fixed = normSemGAS(data[i][ci]);
      if (fixed !== String(data[i][ci])) sheet.getRange(i + 1, ci + 1).setValue(fixed);
    }
  });
  Logger.log('✅ Semester repair complete');
}

// ======== One-time Setup ========
function setupSpreadsheet() {
  ['students','examScores','users','log'].forEach(name => getSheet(name));
  Logger.log('✅ Setup complete! Sheets: students, examScores, users, log');
  Logger.log('If the users sheet was created now, check the execution log for the generated Admin password.');
}

// ======== Utility: export all data as JSON (backup) ========
function exportAllData() {
  const result = {
    students:  sheetToObjects(getSheet('students')),
    examScores: sheetToObjects(getSheet('examScores')),
    users:     sheetToObjects(getSheet('users')).map(u=>{delete u.password;return u;}),
    courseOfferings: getProp('courseOfferings') || {},
    sectionTeachers: getProp('sectionTeachers') || {},
  };
  Logger.log(JSON.stringify(result));
  return result;
}
