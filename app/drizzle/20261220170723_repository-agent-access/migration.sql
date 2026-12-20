CREATE TABLE `repository_agent_access` (
	`repository_id` text NOT NULL,
	`agent_id` text NOT NULL,
	CONSTRAINT `repository_agent_access_pk` PRIMARY KEY(`repository_id`, `agent_id`),
	CONSTRAINT `fk_repository_agent_access_repository_id_repositories_table_id_fk` FOREIGN KEY (`repository_id`) REFERENCES `repositories_table`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_repository_agent_access_agent_id_agents_table_id_fk` FOREIGN KEY (`agent_id`) REFERENCES `agents_table`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `repository_agent_access_agent_idx` ON `repository_agent_access` (`agent_id`,`repository_id`);