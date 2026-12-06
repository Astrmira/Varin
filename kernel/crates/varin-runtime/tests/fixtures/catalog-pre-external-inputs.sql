-- Restore the pre-104 external input fields before dropping their replacement tables.
UPDATE external_turns AS t SET body=json_set(body,'$.inputRef',json((
    SELECT original_ref FROM external_inputs i WHERE i.id=t.id
))) WHERE EXISTS(SELECT 1 FROM external_inputs i WHERE i.id=t.id);
UPDATE external_turns AS t SET body=json_set(body,'$.consumedByTurnId',(
    SELECT turn_id FROM external_input_executions e WHERE e.input_id=t.id AND e.role<>'primary' ORDER BY e.rowid LIMIT 1
)) WHERE EXISTS(SELECT 1 FROM external_input_executions e WHERE e.input_id=t.id AND e.role<>'primary');
DROP TABLE external_input_executions;
DROP TABLE external_inputs;
-- Format 105 added this projection. A pre-104 fixture has neither addition.
DROP TABLE IF EXISTS extension_effect_rules;
