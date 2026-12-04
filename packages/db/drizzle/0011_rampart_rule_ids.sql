-- The project was renamed from Bulkhead to Rampart: posture rule ids move from
-- BH-<category><nnn> to RP-<category><nnn>. Findings are the only rows that
-- store a rule id (their acceptance lives on the same row; finding_events point
-- at findings by id, CVE acceptances are keyed by CVE). A prefix swap is
-- one-to-one, so findings_identity (environment, rule, target) can't collide.
-- audit_log is append-only and hash-chained: its rows keep the ids they were
-- written with, and the UI maps BH- to RP- when it shows them (currentRuleId).
UPDATE `findings` SET `rule_id` = 'RP-' || substr(`rule_id`, 4) WHERE `rule_id` LIKE 'BH-%';
