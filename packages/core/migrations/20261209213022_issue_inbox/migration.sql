CREATE TABLE `inbox_items` (
	`issue_id` text PRIMARY KEY,
	`repo_id` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `fk_inbox_items_issue_id_issues_id_fk` FOREIGN KEY (`issue_id`) REFERENCES `issues`(`id`),
	CONSTRAINT `fk_inbox_items_repo_id_repos_id_fk` FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`)
);
--> statement-breakpoint
ALTER TABLE `projects` ADD `kind` text DEFAULT 'tracker' NOT NULL;