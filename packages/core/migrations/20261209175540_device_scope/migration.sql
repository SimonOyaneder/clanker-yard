ALTER TABLE `device_pairings` ADD `scope` text DEFAULT 'app' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `scope` text DEFAULT 'app' NOT NULL;