-- A campaign mail names the members it reported by member key (`<submission id>:<site report id>`), not by case:
-- a case whose chain confirmed two sites is two members. Every member of a case a mail named counts as reported.
UPDATE `abuse_provider_routes`
SET `resolution_snapshot` = json_set(
	json_remove(`resolution_snapshot`, '$.submissionIds'),
	'$.memberKeys',
	json((
		SELECT json_group_array(`campaign_members`.`submission_id` || ':' || `campaign_members`.`report_id`)
		FROM `campaign_members`
		WHERE `campaign_members`.`submission_id` IN (
			SELECT CAST(`value` AS INTEGER) FROM json_each(`abuse_provider_routes`.`resolution_snapshot`, '$.submissionIds')
		)
	))
)
WHERE json_type(`resolution_snapshot`, '$.submissionIds') = 'array';
