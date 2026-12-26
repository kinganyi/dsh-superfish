// Q13: exercise the human gate and the actual five independent reads against temporary stores.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { contentHash } from '../src/domain/hashing.ts';

const marker = `qforget${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const owner = { actorKind: 'human', humanApprovalVerified: true };
const input = (name, body = `${marker} ${name}`) => ({
  title: name, body, scopeId: 'project-1', scopeKind: 'project', kind: 'lesson',
  createdByKind: 'human', createdById: 'owner', tags: [name],
});
const root = mkdtempSync(join(tmpdir(), 'sf-q13-'));
const open = () => SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
let storage;
function unwrap(result) {
  assert.equal(result.ok, true, result.message);
  return result.data;
}
function seed() {
  storage.controlDb.prepare(`INSERT INTO sf_bots (bot_id,name,scope_kind,scope_id,created_at)
    VALUES ('bot-1','test bot','project','project-1',?)`).run(new Date().toISOString());
  const ids = ['A','B','C','independent'].map(name => {
    const result = storage.writeMemory(name === 'independent' ? input(name, 'keep this') : input(name));
    assert.ok(result.ok, result.message);
    return result.entry.entryId;
  });
  const [a,b,c,peer] = ids;
  for (const [fromEntryId,toEntryId,rel] of [[a,b,'derived_from'],[b,c,'caused_by'],[c,b,'derived_from'],[peer,a,'related']]) {
    assert.ok(storage.linkMemories({ fromEntryId, toEntryId, rel, createdBy: 'owner' }).ok);
  }
  const proposal = storage.memoryDb.prepare(`INSERT INTO mem_admissions
    (proposal_id,scope_id,kind,title,body,content_hash,proposed_by,proposed_at,ready_state,source_refs_json)
    VALUES (?,'project-1','lesson',?,?,?,'bot-1',?,'ready',?)`);
  for (const [name,ref] of [['direct',{kind:'memory',id:a}], ['child',`memory:${c}`], ['similar',`${a}x`]]) {
    const text = name === 'similar' ? 'keep this' : marker;
    proposal.run(name, name, text, contentHash(name,text), new Date().toISOString(), JSON.stringify([ref]));
  }
  return ids;
}
function checkFaces(ids, gone) {
  const engine = new SuperfishEngine(storage);
  const [a,b,c,peer] = ids;
  const search = unwrap(engine.searchFederated({ query: marker, caller: 'human', includeCorpus: false }));
  assert.deepEqual(search.warnings ?? [], []);
  const hits = {
    list: unwrap(engine.listMemories()),
    search: search.hits, // NOT the response's `query` echo
    inject: unwrap(engine.assembleInjectContext({ botId: 'bot-1', projectId: 'project-1', recordAccess: false })),
    detail: unwrap(engine.getMemoryDetail(a)).body,
    admissions: storage.listReadyProposalsByProposer('bot-1'),
  };
  const counts = Object.fromEntries(Object.entries(hits).map(([k,v]) => [k,JSON.stringify(v).split(marker).length-1]));
  for (const [name,count] of Object.entries(counts)) assert.equal(count > 0, !gone, `${name} unexpected hits: ${count}`);
  const db = storage.memoryDb;
  for (const table of ['mem_fts','mem_chunk_fts']) {
    const count = db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE entry_id IN (?,?,?)`).get(a,b,c).n;
    if (gone) assert.equal(count,0,table); else assert.ok(count >= 3,table);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM mem_entries').get().n, 4);
  assert.equal(storage.getMemoryDetail(peer).status,'active');
  assert.equal(storage.getMemoryDetail(peer).body,'keep this');
  assert.equal(db.prepare("SELECT status FROM mem_admissions WHERE proposal_id='similar'").get().status,'proposed');
  if (gone) {
    for (const id of [a,b,c]) {
      const detail = storage.getMemoryDetail(id);
      assert.equal(detail.status,id === a ? 'forgotten' : 'deprecated');
      assert.equal(detail.aiVisible,false);
      assert.equal(detail.body,'');
      assert.equal(storage.setMemoryAiVisible(id,true),null);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM mem_links WHERE from_entry_id IN (?,?,?) OR to_entry_id IN (?,?,?)').get(a,b,c,a,b,c).n,0);
    assert.equal(db.prepare(`SELECT count(*) n FROM mem_admissions WHERE status='rejected' AND ready_state='decided'
      AND admission_note='SOURCE_FORGOTTEN' AND decided_by='owner'`).get().n,2);
    assert.equal(db.prepare('SELECT count(*) n FROM mem_tombstones WHERE entry_id=?').get(a).n,1);
    assert.equal(storage.writeMemory(input('A')).code,'MEM_TOMBSTONED');
    assert.equal(storage.writeMemory({...input('new'),sourceRefs:[{kind:'memory',id:a}]}).code,'MEM_TOMBSTONED');
    assert.equal(unwrap(engine.searchFederated({query:marker,caller:'ai',includeCorpus:false})).hits.length,0);
    assert.ok(!JSON.stringify(unwrap(engine.assembleInjectContext({botId:'bot-1',projectId:'project-1',query:marker,recordAccess:false}))).includes(marker));
  }
  return counts;
}

// Direction is established by the public provenance read, not inferred from the
// English relation spelling. Fresh pairs keep the two forget operations independent.
function checkDirection() {
  const engine = new SuperfishEngine(storage);
  const cases = [];
  for (const rel of ['derived_from', 'caused_by', 'part_of']) {
    for (const target of ['B', 'A']) {
      const scopeId = `direction-${rel}-${target}`;
      const write = (name, kind) => {
        const result = storage.writeMemory({ ...input(name, `${scopeId}-${name}`), scopeId, kind });
        assert.ok(result.ok, result.message);
        return result.entry.entryId;
      };
      // Distinct kinds avoid an automatic same_scope edge hiding the explicit one.
      const b = write('B', 'fact'), a = write('A', 'lesson');
      const linked = storage.linkMemories({ fromEntryId:b, toEntryId:a, rel, createdBy:'owner' });
      assert.ok(linked.ok && linked.created);
      const direction = (from, to) => unwrap(engine.resolveProvenance2Hop('memory', from)).hop1
        .find(edge => edge.rel === rel && edge.node.id === to)?.direction;
      assert.equal(direction(b,a), 'downstream');
      assert.equal(direction(a,b), 'upstream');
      const visible = () => storage.listMemories().filter(m => m.scopeId === scopeId).map(m => m.entryId).sort();
      assert.deepEqual(visible(), [a,b].sort());
      const source = storage.getMemoryDetail(b);
      unwrap(engine.forgetMemory(target === 'B' ? b : a, 'direction fixture', 'owner', owner));
      if (target === 'B') {
        assert.deepEqual(visible(), []);
        assert.equal(storage.getMemoryDetail(a).status, 'deprecated');
        assert.equal(storage.getMemoryDetail(a).body, '');
      } else {
        assert.deepEqual(visible(), [b]);
        assert.deepEqual(storage.getMemoryDetail(b), source);
      }
      cases.push(`${rel}:forget-${target}`);
    }
  }
  return cases;
}
try {
  storage = open();
  const ids = seed();
  const before = checkFaces(ids,false);
  const engine = new SuperfishEngine(storage);
  const forget = () => engine.forgetMemory(ids[0],'Q13 fixture','owner',owner);
  // Final write fails: retirements, both indexes, all links and decisions must roll back together.
  storage.memoryDb.exec(`CREATE TEMP TRIGGER rollback_q13 BEFORE INSERT ON mem_tombstones BEGIN SELECT RAISE(ABORT,'q13_rollback'); END;`);
  const rejected = forget();
  assert.equal(rejected.ok,false);
  assert.match(rejected.message,/q13_rollback/);
  assert.deepEqual(checkFaces(ids,false),before);
  storage.memoryDb.exec('DROP TRIGGER rollback_q13');
  const receipt = unwrap(forget());
  assert.ok(receipt.ftsRowsDeleted >= 6 && receipt.linksRemoved >= 4);
  const after = checkFaces(ids,true);
  storage.close();
  storage = open();
  const reopened = checkFaces(ids,true);
  const direction = checkDirection();
  console.log(JSON.stringify({asOf:new Date().toISOString(),node:process.version, before,after,reopened,rollback:true, direction, tombstone:'MEM_TOMBSTONED', ok:true}));
} finally {
  storage?.close();
  if (dirname(root) === resolve(tmpdir()) && basename(root).startsWith('sf-q13-')) rmSync(root,{recursive:true,force:true});
}
