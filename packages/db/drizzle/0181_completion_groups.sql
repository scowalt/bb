CREATE TABLE IF NOT EXISTS `completion_group_members` (
	`thread_id` text PRIMARY KEY NOT NULL,
	`group_id` text NOT NULL,
	`after_sequence` integer NOT NULL,
	`notified_sequence` integer,
	FOREIGN KEY (`group_id`) REFERENCES `completion_groups`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `completion_group_members_group_idx` ON `completion_group_members` (`group_id`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `completion_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`parent_thread_id` text NOT NULL,
	`parent_turn_id` text,
	`opened_at` integer NOT NULL,
	`sealed_at` integer,
	`first_finished_at` integer,
	FOREIGN KEY (`parent_thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `completion_groups_parent_idx` ON `completion_groups` (`parent_thread_id`);