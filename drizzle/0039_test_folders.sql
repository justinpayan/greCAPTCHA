CREATE TABLE `folder_question_rubrics` (
	`question_set_id` text NOT NULL,
	`question_id` text NOT NULL,
	`revision` integer NOT NULL,
	`rubric_version` integer NOT NULL,
	`rubric_json` text NOT NULL,
	PRIMARY KEY(`question_set_id`, `question_id`, `revision`, `rubric_version`),
	FOREIGN KEY (`question_set_id`) REFERENCES `question_sets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `test_folders` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`name` text NOT NULL,
	`setup_json` text NOT NULL,
	`rubric_version` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `test_folders_owner_idx` ON `test_folders` (`owner_user_id`);--> statement-breakpoint
ALTER TABLE `jobs` ADD `folder_id` text REFERENCES test_folders(id) ON DELETE cascade;--> statement-breakpoint
ALTER TABLE `jobs` ADD `input_key` text;--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_folder_input_unique` ON `jobs` (`folder_id`,`type`,`input_key`);--> statement-breakpoint
ALTER TABLE `question_sets` ADD `folder_id` text REFERENCES test_folders(id) ON DELETE restrict;--> statement-breakpoint
CREATE INDEX `question_sets_folder_idx` ON `question_sets` (`folder_id`);
