import { foldedReference } from './namespace';
// Necessary substring screen on decoded JSON strings, before SQL normalization.
// ASCII pairs match sqlFold; literal escaping keeps legacy references safe too.
// Exact equality below remains authoritative (substrings may overselect).
export function statusHistoryDocumentPath(references: string[]) {
  const pattern = [...new Set(references.map(foldedReference))].map(reference =>
    reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[A-Z]/g, c => `[${c}${c.toLowerCase()}]`)
  ).join('|');
  // Keep nonstrings: the existing #>> conversion also compares malformed scalar
  // evidence as text. Screening must not discard any such historical conflict.
  return '$.data[*].dokumenKegiatan[*].nomorDokKegiatan ? (@.type() != "string" || @ like_regex ' + JSON.stringify(pattern) + ')';
}
