import type { DbPublishedArtifact } from "@/lib/db";

/** The bundle metadata the published-artifacts API returns. */
export function serializePublishedArtifact(row: DbPublishedArtifact) {
  return {
    shortCode: row.short_code,
    url: `/artifacts/${row.short_code}`,
    title: row.title,
    rootPath: row.root_path,
    fileCount: row.file_count,
    totalBytes: row.total_bytes,
    visibility: row.visibility,
    sourceArtifactId: row.source_artifact_id,
    sourceThreadId: row.source_thread_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    viewCount: row.view_count,
  };
}
