// D5: isolated source, sealed backup and three independent damaged copies. No live paths.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { openSqlite } from '../src/storage/sqlite-engine.ts';
import { createBackupOrchestrator, BackupRestoreService } from '../src/app/storage/index.ts';
import { createBackupRestoreRouter, BACKUP_RESTORE_ROUTE_PREFIX } from '../src/host/routes/backup-restore-routes.ts';
import { PathGovernanceService } from '../src/storage/path-governance-service.ts';

const root = mkdtempSync(join(tmpdir(),'sf-d5-'));
const source = join(root,'data');
const sandbox = join(root,'sandboxes');
const destination = join(source,'backups');
const grid = { actor: 'fixture', onBehalfOf: 'human:owner', delegationRef: 'test:storage-d5', recordedBy:'fixture' };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sourceFile = 'docs/projects/w1e/goal.v1.md';
const attachment = 'attachments/sub/试验附件.bin';
const goal = 'D5 只读回读\r\n保持原始字节\r\n';
const blob = Buffer.from([0,13,10,24,66,255]);
const expected = new Map([[sourceFile,goal], [attachment,blob], ['blobs/data.bin',blob], ['avatar/view.png',blob],
  ['station-artifacts/item.bin',blob], ['companion-v2.json','{}'],
  ['storage-locations.json', JSON.stringify({schema:'superfish/storage-locations@1',corpusRoot:source,vaultRoot:join(root,'external')})]]);
const fixturePath = (base,name) => {
  const file = resolve(base,name);
  assert.ok(file.startsWith(join(root,'_').slice(0,-1)) && basename(root).startsWith('sf-d5-'));
  return file;
};
function writeFixture(name, data) {
  const file = fixturePath(source,name);
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,data);
}
function seed(storage) {
  for (const [name,bytes] of expected) writeFixture(name,bytes);
  writeFixture('docs/file.tmp','excluded');
  writeFixture('docs/staging/file.md','excluded');
  const db = storage.controlDb;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO sf_projects(project_id,key,name,type,created_at,updated_at)
    VALUES ('project-1','w1e','storage rehearsal','code',?,?)`).run(now,now);
  db.prepare(`INSERT INTO sf_docs(doc_id,project_id,scope_kind,scope_id,path,title,kind,sha256,created_at,updated_at)
    VALUES ('doc-1','project-1','project','project-1',?,'goal','design',?,?,?)`).run(sourceFile,digest(goal),now,now);
  const memory = storage.writeMemory({ scopeKind:'project',scopeId:'project-1',createdByKind:'human',createdById:'owner',
    kind:'fact',title:'storage',body:'SuperFish recovery probe' });
  assert.ok(memory.ok,memory.message);
  const subject = {kind:'project',id:'project-1'};
  let event;
  for (let n=1;n<=3;n++) event = storage.appendEvent({type:'rehearsal.test',actor:{kind:'human',id:'owner'},
    subject,payload:{n},refs:[subject],traceId:`trace-${n}`});
  return event;
}
function checkManifest(storage,created,tail) {
  const {manifest:m,backupDir,backupId} = created;
  assert.equal(m.formatTag,'sf-backup-v1');
  assert.equal(m.formatVersion,1);
  assert.match(m.pluginVersion,/^\d+\./);
  assert.match(m.gitCommit,/^[a-f0-9]{40}$/);
  assert.equal(m.externalVaultInfo.included,false);
  assert.equal(m.files.length,3 + expected.size);
  assert.equal(new Set(m.files.map(f=>f.relPath)).size,m.files.length);
  for (const [kind,db,ledger] of [['control',storage.controlDb,'sf_migrations'],['memory',storage.memoryDb,'mem_migrations'],['corpus',storage.corpusDb,'corpus_migrations']]) {
    const summary = m.databases[kind];
    assert.equal(summary.userVersion,db.prepare('PRAGMA user_version').get().user_version);
    assert.equal(summary.migrationsCount,db.prepare(`SELECT count(*) n FROM ${ledger}`).get().n);
    assert.ok(summary.migrationsCount>0);
    assert.deepEqual(summary.tables,Object.keys(summary.rowCounts).sort());
  }
  assert.equal(m.databases.control.eventsMaxSeq,tail.seq);
  assert.equal(m.databases.control.eventsTailHash,tail.hash);
  assert.equal(m.databases.control.rowCounts.sf_events,3);
  assert.equal(m.databases.memory.rowCounts.mem_entries,1);
  for (const entry of m.files) {
    const data = readFileSync(join(backupDir,entry.relPath));
    assert.equal(entry.sha256,digest(data));
    assert.equal(entry.size,data.length);
    if (entry.kind==='asset') assert.deepEqual(data,Buffer.from(expected.get(entry.relPath)));
  }
  const rows = storage.controlDb.prepare('SELECT * FROM sf_backup_runs').all();
  assert.equal(rows.length,1);
  assert.equal(rows[0].backup_id,backupId);
  assert.equal(rows[0].manifest_sha256,digest(readFileSync(join(backupDir,'manifest.json'))));
  assert.equal(existsSync(join(backupDir,'backup-manifest.json')),false);
}
function damageEvents(copy) {
  const file = fixturePath(copy,'control.sqlite');
  const db = openSqlite(file);
  try {
    // Corrupt only the disposable copy. Keep FK integrity and reseal physical counts/hash
    // so only a real chain walk (not just size, head hash or row count) can catch this.
    const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE name='trg_sf_events_no_delete'").get().sql;
    db.exec(`DROP TRIGGER trg_sf_events_no_delete; DELETE FROM sf_event_refs WHERE event_seq=2;
      DELETE FROM sf_events WHERE seq=2; ${trigger}; PRAGMA journal_mode=DELETE;`);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally { db.close(); }
  const fileName = fixturePath(copy,'manifest.json');
  const manifest = JSON.parse(readFileSync(fileName,'utf8'));
  const entry = manifest.files.find(f=>f.kind==='control');
  for (const table of ['sf_events','sf_event_refs']) {
    entry.tableCounts[table]--;
    manifest.databases.control.rowCounts[table]--;
  }
  const bytes = readFileSync(file);
  entry.size = entry.sizeBytes = bytes.length;
  entry.sha256 = digest(bytes);
  writeFileSync(fileName,JSON.stringify(manifest,null,2));
}

async function checkPostReplay(service, backupDir) {
  // Modify an earlier database during the last callback. Each case keeps the
  // event chain, core rows and raw SQL smoke intact; only one criterion must fail.
  const failures = {};
  for (const [name, sql, criterion, error] of [
    ['non-core', "DELETE FROM mem_meta WHERE key='schema_edition'", 2, 'post_replay_count:memory:mem_meta'],
    ['business', 'ALTER TABLE mem_utility RENAME COLUMN uses TO legacy_uses', 3, 'smoke_failed:business'],
  ]) {
    const target = fixturePath(sandbox, name);
    const result = await service.restoreToSandbox(backupDir, target, { replayMigrations(file, kind) {
      if (kind !== 'corpus') return;
      const db = openSqlite(fixturePath(dirname(file), 'memory.sqlite'));
      try { db.exec(sql); } finally { db.close(); }
    } });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'VERIFY_FAILED');
    assert.equal(result.replayed, true);
    assert.deepEqual(result.criteria.map(c => c.ok), [true, criterion !== 2, criterion !== 3]);
    assert.equal(result.criteria[criterion-1].detailZh, error);
    assert.equal(result.checks.find(c => c.kind === 'memory').rowCountsMatch, criterion !== 2);
    assert.deepEqual(readdirSync(target), []);
    failures[name] = error;
  }
  return failures;
}

async function checkSoftRefs(storage, adapter) {
  const destDir = fixturePath(root, 'ref-backups');
  const write = (title, sourceRefs) => {
    const result = storage.writeMemory({ scopeKind:'project', scopeId:'project-1', kind:'fact', title,
      body:`reference ${title}`, createdByKind:'human', createdById:'owner', sourceRefs });
    assert.ok(result.ok, result.message);
    return result.entry.entryId;
  };
  const upstream = write('upstream', []);
  write('consumer', [{ kind:'memory', id:upstream }, { kind:'doc', id:'mem_missing' }, 'corpus_segment:7']);
  const good = await adapter.runBackup({ ...grid, destDir });
  assert.deepEqual(good.warnings, []);
  // Historical source pointers are not strong dependency edges. The backup must
  // stay usable while making a distinct missing and forgotten source observable.
  assert.ok(storage.forgetMemory({ entryId:upstream, actorId:'owner', reason:'fixture' }).ok);
  write('missing', ['memory://mem_missing']);
  const before = await adapter.runBackup({ ...grid, destDir });
  const warnings = ['memory_ref_missing:1', 'memory_ref_forgotten:1'];
  assert.deepEqual(before.warnings, warnings);
  const check = adapter.service.verifyBackup(before.backupDir);
  assert.equal(check.ok, true);
  assert.deepEqual(check.warnings, warnings);
  const restored = await adapter.service.restoreToSandbox(before.backupDir, fixturePath(sandbox, 'soft-refs'));
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.warnings, warnings);
  return warnings;
}
let storage;
try {
  storage = SqliteStorage.open({dataDir:source,memoryAccessRetention:false});
  const tail = seed(storage);
  mkdirSync(sandbox);
  const api = createBackupRestoreRouter({backups:new BackupRestoreService({db:storage.controlDb}),
    paths:new PathGovernanceService(storage.controlDb),allowRoots:[sandbox]});
  const post = (action,body) => api({method:'POST',path:`${BACKUP_RESTORE_ROUTE_PREFIX}/backups/${action}`,isOwner:true,body});
  const response = await post('create',grid);
  assert.equal(response.status,200,JSON.stringify(response.body.error));
  const created = response.body.data;
  const {backupDir} = created;
  checkManifest(storage,created,tail);
  const adapter = createBackupOrchestrator(storage);
  assert.deepEqual(adapter.listBackups().map(m=>m.backupId),[created.backupId]);
  const targetDir = join(sandbox,'good');
  const restore = await post('restore-sandbox',{backupDir,targetDir});
  assert.equal(restore.status,200,JSON.stringify(restore.body.data?.criteria));
  const report = restore.body.data;
  assert.equal(report.replayed,true);
  assert.deepEqual(report.criteria.map(c=>[c.criterion,c.ok]),[[1,true],[2,true],[3,true]]);
  for (const [file,bytes] of expected) assert.deepEqual(readFileSync(join(targetDir,file)),Buffer.from(bytes));
  const postReplay = await checkPostReplay(adapter.service, backupDir);
  const mutations = {};
  for (const name of ['corpus-byte','deleted-event','missing-attachment']) {
    const copy = fixturePath(root,name);
    cpSync(backupDir,copy,{recursive:true});
    if (name==='corpus-byte') {
      const file = fixturePath(copy,'corpus.sqlite');
      const bytes = readFileSync(file);
      bytes[bytes.length-1] ^= 1;
      writeFileSync(file,bytes);
    } else if (name==='deleted-event') damageEvents(copy);
    else unlinkSync(fixturePath(copy,attachment));
    const target = join(sandbox,name);
    const failed = await post('restore-sandbox',{backupDir:copy,targetDir:target});
    assert.equal(failed.status,409);
    const result = failed.body.data;
    assert.equal(result.ok,false);
    assert.equal(result.replayed,false);
    assert.equal(existsSync(target),false);
    assert.equal(result.criteria.length,3);
    const [physical,logical,smoke] = result.criteria;
    assert.equal(smoke.ok,false);
    if (name==='deleted-event') {
      assert.equal(physical.ok,true,physical.detailZh);
      assert.equal(logical.ok,false);
      assert.match(logical.detailZh,/firstBrokenSeq=3/);
    } else {
      assert.equal(physical.ok,false);
      assert.match(physical.detailZh,name==='corpus-byte' ? /sha256_mismatch:corpus/ : /file_missing:asset/);
    }
    mutations[name] = result.mismatches;
  }
  assert.ok(adapter.service.verifyBackup(backupDir).ok);
  const extra = join(backupDir,'我的重要笔记.txt');
  writeFileSync(extra,'keep');
  const manual = join(destination,'manual');
  mkdirSync(manual);
  writeFileSync(join(manual,'manifest.json'),JSON.stringify(created.manifest));
  const second = await adapter.runBackup(grid);
  const pruned = adapter.pruneBackups(destination,0);
  assert.deepEqual(pruned.deleted,[second.backupDir]);
  assert.ok(pruned.skipped.includes(backupDir) && pruned.skipped.includes(manual));
  assert.equal(readFileSync(extra,'utf8'),'keep');
  assert.equal(readdirSync(destination).some(x=>x.startsWith('.building-')),false);
  assert.equal(storage.controlDb.prepare('SELECT count(*) n FROM sf_events').get().n,3);
  const warnings = await checkSoftRefs(storage, adapter);
  console.log(JSON.stringify({asOf:new Date().toISOString(), node:process.version,commit:created.manifest.gitCommit,
    files:created.manifest.files.length,ledgerAfterCreate:1,criteria:report.criteria.map(c=>c.ok),replayed:report.replayed,
    mutations,postReplay,warnings,pruned:pruned.deleted.length,protected:pruned.skipped.length,ok:true}));
} finally {
  storage?.close();
  if (dirname(root)===resolve(tmpdir()) && basename(root).startsWith('sf-d5-')) rmSync(root,{recursive:true,force:true});
}
