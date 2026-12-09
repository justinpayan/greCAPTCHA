CREATE TABLE `question_set_revisions` (
	`question_set_id` text NOT NULL,
	`revision` integer NOT NULL,
	`questions_json` text NOT NULL,
	PRIMARY KEY(`question_set_id`, `revision`),
	FOREIGN KEY (`question_set_id`) REFERENCES `question_sets`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `attempts` ADD `question_revision` integer;--> statement-breakpoint
ALTER TABLE `question_sets` ADD `question_revision` integer DEFAULT 0 NOT NULL;