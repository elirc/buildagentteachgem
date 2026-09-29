import { before, beforeEach, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve, basename } from 'node:path';
const require = createRequire(import.meta.url);
const Module = require('node:module');
const originalLoad = Module._load;
let currentUser = 'admin';
const invalidated: string[] = [];
Module._load = function(name: string, ...args: unknown[]) {
  if (name === 'next/headers') return { cookies: () => ({ get: () => ({ value: currentUser }), set: (_key: string, value: string) => { currentUser = value; } }) };
  if (name === 'next/cache') return { revalidatePath: (path: string) => { invalidated.push(path); } };
  return originalLoad.call(this, name, ...args);
};
let db: typeof import('../src/packages/db')['db'];
let actions: typeof import('../src/app/actions');
let logger: typeof import('../src/packages/observability/logging')['logger'];
let savedInfo: typeof logger.info, savedError: typeof logger.error;
const testDirectory = process.env.ASTRA_SCHOOL_TEST_DB;
before(async () => {
  assert.ok(testDirectory && basename(testDirectory).startsWith('astra-school-tests-'), 'Run npm test so a disposable database is provided.');
  assert.equal(process.env.DATABASE_URL, `file:${resolve(testDirectory!, 'verification.db').replaceAll('\\', '/')}`);
  ({ db } = await import('../src/packages/db'));
  actions = await import('../src/app/actions');
  ({ logger } = await import('../src/packages/observability/logging'));
  savedInfo = logger.info; savedError = logger.error;
});
async function snapshot() {
  const tables = ['enrollment','submission','assignment','attendance','auditEvent','backgroundJob','supportNote','interventionPlan'] as const;
  const state: Record<string, unknown> = {};
  for (const table of tables) state[table] = await (db[table] as any).findMany({ orderBy: { id: 'asc' } });
  return state;
}
async function failAudit(action: string) {
  assert.ok(['enrollment.create','assignment.publish','attendance.record','agent.run'].includes(action));
  await db.$executeRawUnsafe(`CREATE TRIGGER fail_audit BEFORE INSERT ON AuditEvent WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`);
}
beforeEach(async () => {
  logger.info = savedInfo; logger.error = savedError; currentUser = 'admin'; invalidated.length = 0;
  process.env.EDU_DEMO_MODE = 'true'; Object.assign(process.env, { NODE_ENV: 'test' });
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_audit');
  for (const table of ['notification','guardianDigest','auditEvent','agentRun','systemLog','backgroundJob','attendance','submission','assignment','enrollment','interventionPlan','supportNote','classSection','course','student','teacher','user']) await (db as any)[table].deleteMany();
  for (const [id, role] of [['admin','Admin'],['teacher-a','Teacher'],['teacher-b','Teacher'],['advisor-a','Advisor'],['advisor-b','Advisor'],['viewer','Viewer']]) {
    await db.user.create({ data: { id, username: id, name: id, email: `${id}@example.test`, role } });
  }
  for (const id of ['teacher-a','teacher-b']) await db.teacher.create({ data: { id, userId: id, firstName: id, lastName:'Teacher',email:`profile-${id}@example.test`,department:'Science',employmentStatus:'Active',subjectsJSON:'[]',officeLocation:'A' } });
  for (const id of ['student-1','student-2','student-3','student-4']) await db.student.create({ data: { id, firstName:id,lastName:'Student',email:`${id}@example.test`,gradeLevel:'10',enrollmentStatus:'Active',studentNumber:id,guardianName:'Guardian',guardianEmail:`guardian-${id}@example.test`,advisorId:id==='student-1'?'advisor-a':'advisor-b' } });
  await db.course.create({ data: { id:'course',code:'SCI',title:'Science',description:'Science course',subject:'Science',gradeLevel:'10',creditHours:1,status:'Active' } });
  for (const [id,teacherId,capacity] of [['section-a','teacher-a',1],['section-b','teacher-b',2]] as const) await db.classSection.create({ data: { id,teacherId,capacity,courseId:'course',term:'Fall',room:'A',scheduleJSON:'[]',status:'Active' } });
  for (const classSectionId of ['section-a','section-b']) await db.enrollment.create({ data: { id:`enrolled-${classSectionId}`,studentId:'student-1',classSectionId,status:'Enrolled' } });
  for (const [id,classSectionId,status] of [['published-a','section-a','Published'],['closed-a','section-a','Closed'],['draft-a','section-a','Draft'],['published-b','section-b','Published']] as const) await db.assignment.create({ data: { id,classSectionId,status,title:id,description:'Task',type:'Homework',dueDate:new Date('2099-01-01'),pointsPossible:100,createdById:'admin' } });
  for (const assignmentId of ['published-a','published-b']) await db.submission.create({ data: { id:`submission-${assignmentId}`,assignmentId,studentId:'student-1',status:'Submitted',contentText:'A thoughtful response.' } });
});
after(async () => { if (db) await db.$disconnect(); Module._load = originalLoad; });

test('Viewer cannot mutate by supplying an administrator identity or operate jobs/agents', async () => {
  currentUser='viewer'; const before=await snapshot();
  await assert.rejects(actions.enrollStudentAction({studentId:'student-2',classSectionId:'section-a',actorId:'admin'}),/permission/);
  await assert.rejects(actions.retryJobAction('guessed'),/permission/);
  await assert.rejects(actions.processQueueAction(),/permission/);
  await assert.rejects(actions.runAgentAction({agentType:'StudentProgressSummary',targetType:'Student',targetId:'student-1',createdById:'admin'}),/permission/);
  assert.deepEqual(await snapshot(),before);assert.equal(await db.agentRun.count(),0);
});
test('Teacher writes use the exact assignment section, and audit identity comes from the session', async () => {
  currentUser='teacher-a';const before=await snapshot();
  await assert.rejects(actions.saveGradeAction({submissionId:'submission-published-b',score:80,feedback:'Good',actorId:'admin'}),/scope/);
  assert.deepEqual(await snapshot(),before);
  const result=await actions.saveGradeAction({submissionId:'submission-published-a',score:80,feedback:'Good',actorId:'admin'});
  assert.equal(result.gradedById,'teacher-a');assert.equal((await db.auditEvent.findFirstOrThrow()).actorId,'teacher-a');
});
test('Advisor notes require the actual student scope', async () => {
  currentUser='advisor-a';const input={visibility:'Shared',noteType:'Academic',content:'Helpful support note',authorId:'admin'};
  await assert.rejects(actions.createSupportNoteAction({...input,studentId:'student-2'}),/scope/);
  const note=await actions.createSupportNoteAction({...input,studentId:'student-1'});assert.equal(note.authorId,'advisor-a');assert.equal(await db.supportNote.count(),1);
});
test('Waitlisted students get work only on promotion; repeated drops do not free another seat', async () => {
  assert.equal((await actions.enrollStudentAction({studentId:'student-2',classSectionId:'section-a'})).status,'Waitlisted');
  await actions.enrollStudentAction({studentId:'student-3',classSectionId:'section-a'});
  assert.equal(await db.submission.count({where:{studentId:'student-2'}}),0);
  await actions.dropStudentAction('enrolled-section-a');
  const promoted=await db.enrollment.findUniqueOrThrow({where:{studentId_classSectionId:{studentId:'student-2',classSectionId:'section-a'}}});assert.equal(promoted.status,'Enrolled');
  assert.deepEqual((await db.submission.findMany({where:{studentId:'student-2'},orderBy:{assignmentId:'asc'}})).map(row=>row.assignmentId),['closed-a','published-a']);
  const before=await snapshot();await actions.dropStudentAction('enrolled-section-a');assert.deepEqual(await snapshot(),before);
  assert.equal(await db.enrollment.count({where:{classSectionId:'section-a',status:'Enrolled'}}),1);
});
test('FIFO promotion skips an inactive oldest candidate', async () => {
  await db.student.update({where:{id:'student-2'},data:{enrollmentStatus:'Withdrawn'}});
  await db.enrollment.create({data:{id:'oldest',studentId:'student-2',classSectionId:'section-a',status:'Waitlisted',createdAt:new Date('2026-01-01')}});
  await db.enrollment.create({data:{id:'eligible',studentId:'student-3',classSectionId:'section-a',status:'Waitlisted',createdAt:new Date('2026-01-02')}});
  await actions.dropStudentAction('enrolled-section-a');assert.equal((await db.enrollment.findUniqueOrThrow({where:{id:'eligible'}})).status,'Enrolled');assert.equal((await db.enrollment.findUniqueOrThrow({where:{id:'oldest'}})).status,'Waitlisted');
});
test('Concurrent requests cannot both consume the last SQLite seat', async () => {
  const results=await Promise.allSettled(['student-2','student-3'].map(studentId=>actions.enrollStudentAction({studentId,classSectionId:'section-b'})));
  assert.ok(results.some(result=>result.status==='fulfilled'));
  assert.equal(await db.enrollment.count({where:{classSectionId:'section-b',status:'Enrolled'}}),2);
  assert.ok(results.filter(result=>result.status==='fulfilled' && result.value.status==='Enrolled').length===1);
});
test('A final enrollment audit failure rolls back enrollment, work and queued jobs', async () => {
  const before=await snapshot();await failAudit('enrollment.create');
  await assert.rejects(actions.enrollStudentAction({studentId:'student-2',classSectionId:'section-b'}));assert.deepEqual(await snapshot(),before);assert.deepEqual(invalidated,[]);
});
test('Publication creates only roster gaps and reports actual inserted count', async () => {
  await db.classSection.update({where:{id:'section-a'},data:{capacity:2}});await actions.enrollStudentAction({studentId:'student-2',classSectionId:'section-a'});
  await db.submission.create({data:{assignmentId:'draft-a',studentId:'student-1',status:'NotStarted'}});
  const result=await actions.publishAssignmentAction('draft-a');assert.equal(result.submissionsCreated,1);
  const event=await db.auditEvent.findFirstOrThrow({where:{action:'assignment.publish'}});assert.equal(JSON.parse(event.metadataJSON!).submissionsCreated,1);
  assert.equal(await db.submission.count({where:{assignmentId:'draft-a'}}),2);
});
test('Publication audit failure restores Draft status, submissions and jobs', async () => {
  const before=await snapshot();await failAudit('assignment.publish');await assert.rejects(actions.publishAssignmentAction('draft-a'));assert.deepEqual(await snapshot(),before);
});
test('Attendance preflights the whole roster, duplicates and calendar date before writes', async () => {
  currentUser='teacher-a';const before=await snapshot();const input={classSectionId:'section-a',date:'2026-09-19',records:[{studentId:'student-1',status:'Present'},{studentId:'student-2',status:'Present'}]};
  await assert.rejects(actions.recordAttendanceAction(input),/roster/);
  await assert.rejects(actions.recordAttendanceAction({...input,records:[input.records[0],input.records[0]]}),/unique/);
  await assert.rejects(actions.recordAttendanceAction({...input,date:'2026-02-30',records:[input.records[0]]}),/date/);
  await assert.rejects(actions.recordAttendanceAction({...input,classSectionId:'section-b',records:[input.records[0]]}),/scope/);assert.deepEqual(await snapshot(),before);
});
test('Attendance and its audit roll back together on a real SQLite trigger failure', async () => {
  const before=await snapshot();await failAudit('attendance.record');await assert.rejects(actions.recordAttendanceAction({classSectionId:'section-a',date:'2026-09-19',records:[{studentId:'student-1',status:'Present'}]}));assert.deepEqual(await snapshot(),before);
});
test('Agent permissions precede Pending creation, and optional logging cannot overwrite success', async () => {
  currentUser='teacher-a';await assert.rejects(actions.runAgentAction({agentType:'AssignmentFeedback',targetType:'Submission',targetId:'submission-published-b'}),/scope/);assert.equal(await db.agentRun.count(),0);
  logger.info=async()=>{throw new Error('optional log unavailable');};logger.error=async()=>{throw new Error('optional error log unavailable');};
  const id=await actions.runAgentAction({agentType:'AssignmentFeedback',targetType:'Submission',targetId:'submission-published-a',createdById:'admin'});
  const run=await db.agentRun.findUniqueOrThrow({where:{id}});assert.equal(run.status,'Succeeded');assert.equal(run.createdById,'teacher-a');assert.ok(run.outputJSON);assert.equal(await db.auditEvent.count({where:{action:'agent.run',entityId:id}}),1);
});
test('Agent success and audit are atomic when audit persistence fails', async () => {
  await failAudit('agent.run');const id=await actions.runAgentAction({agentType:'AssignmentFeedback',targetType:'Submission',targetId:'submission-published-a'});
  const run=await db.agentRun.findUniqueOrThrow({where:{id}});assert.equal(run.status,'Failed');assert.equal(run.outputJSON,null);assert.equal(await db.auditEvent.count({where:{action:'agent.run'}}),0);
});
test('Mock identity fails closed unless local simulation is explicitly enabled', async () => {
  process.env.EDU_DEMO_MODE='false';await assert.rejects(actions.enrollStudentAction({studentId:'student-2',classSectionId:'section-a'}),/disabled/);
  await assert.rejects(actions.switchUserAction('admin'),/disabled/);process.env.EDU_DEMO_MODE='true';Object.assign(process.env, { NODE_ENV: 'production' });await assert.rejects(actions.processQueueAction(),/disabled/);
});

test('Teacher agent snapshots exclude advisor-only support notes', async () => {
  currentUser='teacher-a';
  for (const visibility of ['TeacherOnly','AdvisorOnly']) await db.supportNote.create({data:{studentId:'student-1',authorId:'admin',visibility,noteType:'Academic',content:visibility}});
  const id=await actions.runAgentAction({agentType:'StudentProgressSummary',targetType:'Student',targetId:'student-1'});
  const run=await db.agentRun.findUniqueOrThrow({where:{id}});assert.equal(run.status,'Succeeded');
  assert.deepEqual(JSON.parse(run.inputSnapshotJSON).supportNotes.map((note:any)=>note.content),['TeacherOnly']);
});
