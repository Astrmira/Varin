-- Derived access paths over the existing journal and its surviving per-file choices.
CREATE INDEX IF NOT EXISTS text_receipt_path
ON operations(coalesce(json_extract(result_json,'$.provenance.evidence.source.root'),json_extract(result_json,'$.__textReceipt.source.root')),coalesce(json_extract(result_json,'$.provenance.evidence.path'),json_extract(result_json,'$.__textReceipt.path')),coalesce(json_extract(result_json,'$.provenance.evidence.sequence'),json_extract(result_json,'$.__textReceipt.sequence')))
WHERE kind='file.apply' AND state='committed' AND coalesce(json_type(result_json,'$.provenance.evidence'),json_type(result_json,'$.__textReceipt'))='object';

CREATE INDEX IF NOT EXISTS text_receipt_branch
ON operations(coalesce(json_extract(result_json,'$.provenance.evidence.branch'),json_extract(result_json,'$.__textReceipt.branch')),coalesce(json_extract(result_json,'$.provenance.evidence.source.workspace'),json_extract(result_json,'$.__textReceipt.source.workspace')),coalesce(json_extract(result_json,'$.provenance.evidence.sequence'),json_extract(result_json,'$.__textReceipt.sequence')))
WHERE kind='file.apply' AND state='committed' AND coalesce(json_type(result_json,'$.provenance.evidence'),json_type(result_json,'$.__textReceipt'))='object';

CREATE INDEX IF NOT EXISTS text_receipt_point
ON operations(coalesce(json_extract(result_json,'$.provenance.evidence.checkpoint'),json_extract(result_json,'$.__textReceipt.checkpoint')),coalesce(json_extract(result_json,'$.provenance.evidence.source.workspace'),json_extract(result_json,'$.__textReceipt.source.workspace')),coalesce(json_extract(result_json,'$.provenance.evidence.path'),json_extract(result_json,'$.__textReceipt.path')))
WHERE kind='file.apply' AND state='committed' AND coalesce(json_type(result_json,'$.provenance.evidence'),json_type(result_json,'$.__textReceipt'))='object';

CREATE INDEX IF NOT EXISTS text_receipt_sequence
ON operations(coalesce(json_extract(result_json,'$.provenance.evidence.sequence'),json_extract(result_json,'$.__textReceipt.sequence')))
WHERE kind='file.apply' AND state='committed' AND coalesce(json_type(result_json,'$.provenance.evidence'),json_type(result_json,'$.__textReceipt'))='object';

CREATE INDEX IF NOT EXISTS text_fact_path
ON metadata(json_extract(value,'$.evidence.source.root'),json_extract(value,'$.evidence.path'),json_extract(value,'$.evidence.sequence'))
WHERE key GLOB 'file-text-format-v1:*';

CREATE INDEX IF NOT EXISTS text_fact_branch
ON metadata(json_extract(value,'$.evidence.branch'),json_extract(value,'$.evidence.source.workspace'),json_extract(value,'$.evidence.sequence'))
WHERE key GLOB 'file-text-format-v1:*';

CREATE INDEX IF NOT EXISTS text_fact_point
ON metadata(json_extract(value,'$.evidence.checkpoint'),json_extract(value,'$.evidence.source.workspace'),json_extract(value,'$.evidence.path'))
WHERE key GLOB 'file-text-format-v1:*';

CREATE INDEX IF NOT EXISTS text_fact_sequence
ON metadata(json_extract(value,'$.evidence.sequence'))
WHERE key GLOB 'file-text-format-v1:*';

CREATE INDEX IF NOT EXISTS text_candidate_sequence
ON operations(json_extract(result_json,'$.__textReceiptSequence'))
WHERE kind='working.result.prepare' AND state='committed';

CREATE VIEW IF NOT EXISTS file_text_current AS
  SELECT key AS fact_key, json_extract(value,'$.operationId') AS operation,
    json_extract(value,'$.evidence') AS evidence, json_extract(value,'$.evidence.source.root') AS root,
    json_extract(value,'$.evidence.path') AS path,
    json_extract(value,'$.evidence.branch') AS branch,
    json_extract(value,'$.evidence.source.workspace') AS workspace,
    json_extract(value,'$.evidence.checkpoint') AS checkpoint,
    json_extract(value,'$.evidence.sequence') AS sequence
  FROM metadata WHERE key GLOB 'file-text-format-v1:*';

CREATE VIEW IF NOT EXISTS file_text_history AS
  SELECT o.operation_id AS operation,
    CASE WHEN json_extract(o.result_json,'$.status')='applied'
      AND coalesce(json_extract(o.result_json,'$.provenance.textWrite.grant'),json_extract(o.result_json,'$.provenance.textLegacy.grant'),json_extract(o.result_json,'$.textMutation.grant'),json_extract(o.result_json,'$.__nativeGrantId'))=coalesce(json_extract(o.result_json,'$.provenance.evidence.source.grant'),json_extract(o.result_json,'$.__textReceipt.source.grant'))
      AND coalesce(json_extract(o.result_json,'$.provenance.textWrite.epoch'),json_extract(o.result_json,'$.provenance.textLegacy.epoch'),json_extract(o.result_json,'$.textMutation.epoch'),json_extract(o.result_json,'$.__nativeEpoch'))=coalesce(json_extract(o.result_json,'$.provenance.evidence.source.epoch'),json_extract(o.result_json,'$.__textReceipt.source.epoch'))
      AND coalesce(json_extract(o.result_json,'$.provenance.textWrite.format'),json_extract(o.result_json,'$.provenance.textLegacy.format'),json_extract(o.result_json,'$.textMutation.format'),json_extract(o.result_json,'$.__textFormat'))=coalesce(json_extract(o.result_json,'$.provenance.evidence.after'),json_extract(o.result_json,'$.__textReceipt.after'))
      AND json_extract(json_extract(o.result_json,'$.stateJson'),'$.objectHash')=coalesce(json_extract(o.result_json,'$.provenance.evidence.targetHash'),json_extract(o.result_json,'$.__textReceipt.targetHash'))
      THEN coalesce(json_extract(o.result_json,'$.provenance.evidence'),json_extract(o.result_json,'$.__textReceipt')) END AS evidence,
    coalesce(json_extract(result_json,'$.provenance.evidence.source.root'),json_extract(result_json,'$.__textReceipt.source.root')) AS root,
    coalesce(json_extract(result_json,'$.provenance.evidence.path'),json_extract(result_json,'$.__textReceipt.path')) AS path,
    coalesce(json_extract(result_json,'$.provenance.evidence.branch'),json_extract(result_json,'$.__textReceipt.branch')) AS branch,
    coalesce(json_extract(result_json,'$.provenance.evidence.source.workspace'),json_extract(result_json,'$.__textReceipt.source.workspace')) AS workspace,
    coalesce(json_extract(result_json,'$.provenance.evidence.checkpoint'),json_extract(result_json,'$.__textReceipt.checkpoint')) AS checkpoint,
    coalesce(json_extract(result_json,'$.provenance.evidence.sequence'),json_extract(result_json,'$.__textReceipt.sequence')) AS sequence
  FROM operations o JOIN operation_owners w ON w.operation_id=o.operation_id
  WHERE kind='file.apply' AND state='committed' AND coalesce(json_type(result_json,'$.provenance.evidence'),json_type(result_json,'$.__textReceipt'))='object' AND coalesce(json_extract(result_json,'$.provenance.evidence.source.workspace'),json_extract(result_json,'$.__textReceipt.source.workspace'))=w.workspace_id
  UNION ALL
  SELECT operation,evidence,root,path,branch,workspace,checkpoint,sequence FROM file_text_current f
  WHERE NOT EXISTS (SELECT 1 FROM operations o JOIN operation_owners w ON w.operation_id=o.operation_id
    WHERE o.operation_id=f.operation AND o.kind='file.apply' AND o.state='committed'
      AND w.workspace_id=f.workspace AND coalesce(json_extract(o.result_json,'$.provenance.evidence.sequence'),json_extract(o.result_json,'$.__textReceipt.sequence'))=f.sequence);
