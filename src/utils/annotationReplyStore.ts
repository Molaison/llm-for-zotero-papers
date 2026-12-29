import type { AnnotationReplyBatch } from "../shared/types";

// Annotation delivery lives in the chat SQLite store, not reader preferences.
// Claims span conversations so changing tabs cannot resend a frozen version.
// This module stays free of the chat store so the presentation layer can read
// a batch without dragging the agent tool stack into its import graph.
const ANNOTATION_BATCHES = "llm_for_zotero_annotation_batches";
const ANNOTATION_CLAIMS = "llm_for_zotero_annotation_claims";

export async function initAnnotationReplyStore(): Promise<void> {
  await Zotero.DB.queryAsync(`CREATE TABLE IF NOT EXISTS ${ANNOTATION_BATCHES} (
    id TEXT PRIMARY KEY, conversation_key INTEGER NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL)`);
  await Zotero.DB.queryAsync(`CREATE TABLE IF NOT EXISTS ${ANNOTATION_CLAIMS} (
    identity TEXT NOT NULL, version TEXT NOT NULL, batch_id TEXT NOT NULL,
    generated_block TEXT, PRIMARY KEY(identity, version))`);
}
export async function loadAnnotationReplyBatches(conversationKey?: number): Promise<AnnotationReplyBatch[]> {
  await initAnnotationReplyStore();
  const rows = await Zotero.DB.queryAsync(`SELECT payload FROM ${ANNOTATION_BATCHES}${conversationKey === undefined ? "" : " WHERE conversation_key = ?"} ORDER BY created_at DESC`, conversationKey === undefined ? [] : [conversationKey]);
  return (rows || []).map(row => JSON.parse(String(row.payload)));
}
export async function loadAnnotationReplyBatch(id: string): Promise<AnnotationReplyBatch> {
  await initAnnotationReplyStore();
  const rows = await Zotero.DB.queryAsync(`SELECT payload FROM ${ANNOTATION_BATCHES} WHERE id = ?`, [id]);
  if (!rows?.length) throw new Error("找不到批注批次；未发送或回写。");
  return JSON.parse(rows[0].payload);
}
export async function saveAnnotationReplyBatch(batch: AnnotationReplyBatch): Promise<void> {
  await Zotero.DB.queryAsync(`INSERT OR REPLACE INTO ${ANNOTATION_BATCHES} (id, conversation_key, created_at, payload) VALUES (?, ?, ?, ?)`, [batch.id, batch.conversationKey, batch.createdAt, JSON.stringify(batch)]);
}
type AnnotationReplyClaim = {
  version: string;
  batch_id: string;
  generated_block: string | null;
};

/** Read the visible annotations in bounded SQLite parameter groups. */
export async function getAnnotationReplyClaimsByIdentity(identities: string[]) {
  const result = new Map<string, AnnotationReplyClaim[]>();
  if (!identities.length) return result;
  await initAnnotationReplyStore();
  const unique = [...new Set(identities)];
  for (let start = 0; start < unique.length; start += 500) {
    const group = unique.slice(start, start + 500);
    const rows = await Zotero.DB.queryAsync(
      `SELECT identity, version, batch_id, generated_block FROM ${ANNOTATION_CLAIMS}
       WHERE identity IN (${group.map(() => "?").join(",")})`,
      group,
    );
    for (const row of rows || []) {
      const key = String(row.identity);
      const claims = result.get(key) || [];
      claims.push({
        version: String(row.version),
        batch_id: String(row.batch_id),
        generated_block: row.generated_block == null ? null : String(row.generated_block),
      });
      result.set(key, claims);
    }
  }
  return result;
}
export async function getAnnotationReplyClaims(identity: string) {
  return (await getAnnotationReplyClaimsByIdentity([identity])).get(identity) || [];
}
export async function reserveAnnotationReplyBatch(batch: AnnotationReplyBatch): Promise<void> {
  await initAnnotationReplyStore();
  await Zotero.DB.executeTransaction(async () => {
    const existing = await getAnnotationReplyClaimsByIdentity(batch.targets.map(t => t.identity));
    for (const target of batch.targets) {
      const claims = existing.get(target.identity) || [];
      if (claims.some(claim => claim.version === target.version)) throw new Error(`${target.identity} 此版本已发送、进行中或结果未确认；不会重复发送。`);
      await Zotero.DB.queryAsync(`INSERT INTO ${ANNOTATION_CLAIMS} (identity, version, batch_id) VALUES (?, ?, ?)`, [target.identity, target.version, batch.id]);
    }
    await saveAnnotationReplyBatch(batch);
  });
}
export async function releaseUnsentAnnotationReplyBatch(ref: Pick<AnnotationReplyBatch, "id">): Promise<void> {
  await Zotero.DB.executeTransaction(async () => {
    const batch = await loadAnnotationReplyBatch(ref.id);
    if (batch.status !== "inflight") return;
    await Zotero.DB.queryAsync(`DELETE FROM ${ANNOTATION_CLAIMS} WHERE batch_id = ? AND generated_block IS NULL`, [batch.id]);
    batch.status = "not-sent";
    await saveAnnotationReplyBatch(batch);
  });
}
/** Only an explicit user action may release an uncertain dispatch. Retain
 * its audit record and reject late callbacks under the same transaction. */
export async function releaseUnconfirmedBatch(id: string): Promise<void> {
  await Zotero.DB.executeTransaction(async () => {
    const batch = await loadAnnotationReplyBatch(id);
    if (batch.status !== "uncertain" || batch.rawAnswer !== undefined) {
      throw new Error("批次状态已变化，请刷新后检查。");
    }
    await Zotero.DB.queryAsync(`DELETE FROM ${ANNOTATION_CLAIMS} WHERE batch_id = ? AND generated_block IS NULL`, [batch.id]);
    batch.status = "released";
    batch.error = "已手动解除锁定，未自动重发。";
    await saveAnnotationReplyBatch(batch);
  });
}

export async function recordAnnotationReplyBlock(identity: string, version: string, block: string): Promise<void> {
  await Zotero.DB.queryAsync(`UPDATE ${ANNOTATION_CLAIMS} SET generated_block = ? WHERE identity = ? AND version = ?`, [block, identity, version]);
}
